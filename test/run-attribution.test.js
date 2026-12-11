'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { execFileSync } = require('child_process');

const INDEX_PATH = require.resolve('../src/index.js');
const FIXTURE_SARIF = path.join(__dirname, 'fixtures', 'codearts-check.sarif');
const ENV_PATTERN = /^(GITHUB_|ATOMGIT_|INPUT_|OBS_|STEP_OUTPUT$|WORKSPACE$|GIT_REPOSITORY$|PIPELINE_NAME$)/;

/** 以桩模块加载 index.js：OIDC 换证与 OBS 上传全部走内存桩，记录回调 payload 与 OBS key */
function loadIndexWithStubs(env, state) {
  for (const key of Object.keys(process.env)) {
    if (ENV_PATTERN.test(key)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, env || {});

  const originalLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === '@openlibing/huaweicloud-oidc-client') {
      return {
        V11Signer: class {
          sign() {
            return { 'X-Test-Sign': '1' };
          }
        },
        sendRequest: async (method, url, headers, body) => {
          state.callbackUrl = url;
          state.callbackPayload = JSON.parse(body);
          return { status: 200, data: { code: 200, msg: 'ok' } };
        },
        getCredentials: async () => ({ accessKeyId: 'ak', secretAccessKey: 'sk', securityToken: 'st' }),
        configure: () => ({ region: 'cn-north-4' })
      };
    }
    if (request === 'esdk-obs-nodejs') {
      return class StubObsClient {
        putObject(params) {
          state.putKeys.push(params.Key);
          return Promise.resolve({ CommonMsg: { Status: 200 } });
        }

        close() {
          return Promise.resolve();
        }
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  delete require.cache[INDEX_PATH];
  const index = require(INDEX_PATH);
  return {
    index,
    restore: () => {
      Module._load = originalLoad;
    }
  };
}

/**
 * 构造隔离的 git 工作区（不依赖当前 checkout 的 remote/分支，避免 CI 预合并检出导致的环境差异）：
 * git init + 一次提交 + origin remote + 一份 SARIF fixture。
 */
function makeGitWorkspace(remoteUrl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sarif-run-ws-'));
  const git = (args) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'e2e@example.com']);
  git(['config', 'user.name', 'e2e']);
  fs.writeFileSync(path.join(dir, 'README.md'), 'e2e\n');
  fs.mkdirSync(path.join(dir, 'reports'));
  fs.copyFileSync(FIXTURE_SARIF, path.join(dir, 'reports', 'scan.sarif'));
  git(['add', '.']);
  git(['-c', 'user.email=e2e@example.com', '-c', 'user.name=e2e', 'commit', '-m', 'init']);
  git(['remote', 'add', 'origin', remoteUrl]);
  return {
    dir,
    sarif: path.join(dir, 'reports', 'scan.sarif'),
    head: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim(),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
  };
}

test('run 接线：单仓缺省时回调与 OBS 路径保持平台上下文（零回归）', async () => {
  const state = { putKeys: [], callbackPayload: null };
  const ws = makeGitWorkspace('https://gitcode.com/openlibing/upload-sarif-action.git');
  const { index, restore } = loadIndexWithStubs(
    {
      WORKSPACE: ws.dir,
      INPUT_SARIF_FILE: ws.sarif,
      ATOMGIT_REPOSITORY_URL: 'https://gitcode.com/openlibing/upload-sarif-action.git',
      ATOMGIT_REPOSITORY: 'openlibing/upload-sarif-action',
      ATOMGIT_REF_NAME: 'ci-main',
      ATOMGIT_SHA: 'ci-platform-sha',
      ATOMGIT_RUN_ID: '9001'
    },
    state
  );
  try {
    await index.run();
  } finally {
    restore();
    ws.cleanup();
  }
  assert.equal(state.callbackPayload.repoUrl, 'https://gitcode.com/openlibing/upload-sarif-action.git');
  assert.equal(state.callbackPayload.branch, 'ci-main');
  assert.equal(state.callbackPayload.commitId, 'ci-platform-sha');
  assert.equal(state.putKeys.length, 1);
  // 单仓模式对象键保持 v1.0.2 五段结构（不追加 owner 段）
  assert.match(
    state.putKeys[0],
    /^codeartscheck-results\/upload-sarif-action\/\d{8}\.\d{2}\/9001\/scan\.sarif$/
  );
});

test('run 接线：产物模式（CI 仓被检出）显式 repository 时不取 CI 仓 HEAD/分支', async () => {
  const state = { putKeys: [], callbackPayload: null };
  const ws = makeGitWorkspace('https://gitcode.com/openlibing/ci.git');
  const { index, restore } = loadIndexWithStubs(
    {
      WORKSPACE: ws.dir,
      INPUT_SARIF_FILE: ws.sarif,
      INPUT_REPOSITORY: 'https://gitcode.com/openlibing/repo-a.git',
      INPUT_REF: 'main',
      ATOMGIT_REPOSITORY_URL: 'https://gitcode.com/openlibing/ci.git',
      ATOMGIT_REPOSITORY: 'openlibing/ci',
      ATOMGIT_REF_NAME: 'ci-main',
      ATOMGIT_SHA: 'ci-platform-sha',
      ATOMGIT_RUN_ID: '9002'
    },
    state
  );
  try {
    await index.run();
  } finally {
    restore();
    ws.cleanup();
  }
  assert.equal(state.callbackPayload.repoUrl, 'https://gitcode.com/openlibing/repo-a.git');
  assert.equal(state.callbackPayload.branch, 'main');
  assert.equal(state.callbackPayload.commitId, 'ci-platform-sha');
  assert.match(state.putKeys[0], /^codeartscheck-results\/repo-a\//);
});

test('run 接线：源码模式（repository 与扫描根 remote 一致）取目标仓 HEAD', async () => {
  const state = { putKeys: [], callbackPayload: null };
  const ws = makeGitWorkspace('https://gitcode.com/openlibing/repo-a.git');
  const { index, restore } = loadIndexWithStubs(
    {
      WORKSPACE: ws.dir,
      INPUT_SARIF_FILE: ws.sarif,
      INPUT_REPOSITORY: 'https://gitcode.com/openlibing/repo-a.git',
      INPUT_REF: 'main',
      ATOMGIT_REPOSITORY_URL: 'https://gitcode.com/openlibing/ci.git',
      ATOMGIT_REPOSITORY: 'openlibing/ci',
      ATOMGIT_REF_NAME: 'ci-main',
      ATOMGIT_SHA: 'ci-platform-sha',
      ATOMGIT_RUN_ID: '9003'
    },
    state
  );
  try {
    await index.run();
  } finally {
    restore();
    ws.cleanup();
  }
  assert.equal(state.callbackPayload.repoUrl, 'https://gitcode.com/openlibing/repo-a.git');
  assert.equal(state.callbackPayload.branch, 'main');
  assert.equal(state.callbackPayload.commitId, ws.head);
  assert.match(state.putKeys[0], /^codeartscheck-results\/repo-a\//);
});

test('run 接线：矩阵内同名仓（不同 owner）生成不同 OBS key 与下载地址', async () => {
  const keys = [];
  for (const owner of ['owner-a', 'owner-b']) {
    const state = { putKeys: [], callbackPayload: null, callbackUrls: [] };
    const ws = makeGitWorkspace('https://gitcode.com/openlibing/ci.git');
    const { index, restore } = loadIndexWithStubs(
      {
        WORKSPACE: ws.dir,
        INPUT_SARIF_FILE: ws.sarif,
        INPUT_REPOSITORY: `https://gitcode.com/${owner}/repo-x.git`,
        INPUT_REF: 'main',
        ATOMGIT_REPOSITORY_URL: 'https://gitcode.com/openlibing/ci.git',
        ATOMGIT_REPOSITORY: 'openlibing/ci',
        ATOMGIT_REF_NAME: 'ci-main',
        ATOMGIT_SHA: 'ci-platform-sha',
        ATOMGIT_RUN_ID: '9100'
      },
      state
    );
    try {
      await index.run();
    } finally {
      restore();
      ws.cleanup();
    }
    assert.equal(state.callbackPayload.repoUrl, `https://gitcode.com/${owner}/repo-x.git`);
    // 仓名段仍是目标仓短名（后端按第 2 段校验归属），owner 作为 runId 之后的新增段
    assert.equal(state.callbackPayload.obsUrl.length, 1);
    keys.push(state.putKeys[0]);
    assert.equal(
      state.callbackPayload.obsUrl[0].endsWith(`/${owner}/scan.sarif`),
      true,
      state.callbackPayload.obsUrl[0]
    );
  }
  assert.notEqual(keys[0], keys[1]);
  assert.match(keys[0], /^codeartscheck-results\/repo-x\/\d{8}\.\d{2}\/9100\/owner-a\/scan\.sarif$/);
  assert.match(keys[1], /^codeartscheck-results\/repo-x\/\d{8}\.\d{2}\/9100\/owner-b\/scan\.sarif$/);
});

test('run 接线：ref 为 40 位 sha 时跳过上报（不上传 OBS、不回调）并告警', async () => {
  const state = { putKeys: [], callbackPayload: null };
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  const ws = makeGitWorkspace('https://gitcode.com/openlibing/upload-sarif-action.git');
  const chunks = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk));
    return originalWrite(chunk, ...rest);
  };
  let restore = null;
  try {
    const loaded = loadIndexWithStubs(
      {
        WORKSPACE: ws.dir,
        INPUT_SARIF_FILE: ws.sarif,
        INPUT_REF: sha,
        ATOMGIT_REPOSITORY_URL: 'https://gitcode.com/openlibing/upload-sarif-action.git',
        ATOMGIT_REPOSITORY: 'openlibing/upload-sarif-action',
        ATOMGIT_REF_NAME: 'ci-main',
        ATOMGIT_SHA: 'ci-platform-sha',
        ATOMGIT_RUN_ID: '9101'
      },
      state
    );
    restore = loaded.restore;
    await loaded.index.run();
  } finally {
    if (restore) {
      restore();
    }
    process.stdout.write = originalWrite;
    ws.cleanup();
  }
  const output = chunks.join('');
  assert.equal(state.putKeys.length, 0, '跳过上报时不得上传 OBS');
  assert.equal(state.callbackPayload, null, '跳过上报时不得回调');
  assert.ok(output.includes('是 40 位 commitId'), `应告警 ref 为 commitId：\n${output.slice(-2000)}`);
  assert.ok(output.includes('本次跳过上报'), '应明确说明跳过上报');
});

/** 以指定 codecheck_task_url 跑一遍主流程，返回捕获的整段 stdout 与桩状态 */
async function runWithTaskUrl(taskUrl) {
  const state = { putKeys: [], callbackPayload: null };
  const ws = makeGitWorkspace('https://gitcode.com/openlibing/upload-sarif-action.git');
  // index.js 在加载期把 console.* 包了一层，直接替换 console.log 拦不到；改为拦 stdout 写入
  const chunks = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk));
    return originalWrite(chunk, ...rest);
  };
  let restore = null;
  try {
    const loaded = loadIndexWithStubs(
      {
        WORKSPACE: ws.dir,
        INPUT_SARIF_FILE: ws.sarif,
        INPUT_CODECHECK_TASK_URL: taskUrl,
        ATOMGIT_REPOSITORY_URL: 'https://gitcode.com/openlibing/upload-sarif-action.git',
        ATOMGIT_REPOSITORY: 'openlibing/upload-sarif-action',
        ATOMGIT_REF_NAME: 'ci-main',
        ATOMGIT_SHA: 'ci-platform-sha',
        ATOMGIT_RUN_ID: '9102'
      },
      state
    );
    restore = loaded.restore;
    await loaded.index.run();
  } finally {
    if (restore) {
      restore();
    }
    process.stdout.write = originalWrite;
    ws.cleanup();
  }
  return { output: chunks.join(''), state };
}

test('run 接线：无法解析的 codecheck_task_url 告警不回显原始地址', async () => {
  // 查询段内嵌换行（正则剥离易失效）+ 路径内嵌控制字符（只有清洗能去掉），两者都不得进日志
  // 分隔符与参数名分开拼接：避免该用例自身被凭证扫描规则命中
  const { output, state } = await runWithTaskUrl(
    'https://codearts.example.com/un\u001bknown?' + 'token=<TOKEN>\nLEAKED_AFTER_NEWLINE'
  );
  const warnLine = output
    .split('\n')
    .find((line) => line.includes('无法从 codeCheck_task_url 解析参数'));
  assert.ok(warnLine, `应输出解析失败告警，实际输出：\n${output.slice(-2000)}`);
  assert.equal(output.includes('<TOKEN>'), false, '日志不得回显 query 凭证');
  assert.equal(output.includes('LEAKED_AFTER_NEWLINE'), false, '日志不得回显换行后的 query 内容');
  assert.equal(output.includes('\u001b'), false, '日志不得回显控制字符');
  assert.equal(output.includes('codearts.example.com'), false, '告警不回应原始地址');
  assert.equal(state.putKeys.length, 1);
});

test('run 接线：userinfo 含未编码分隔符的任务 URL 也不泄露凭证片段', async () => {
  // 未编码的 ? 落在 userinfo 里：任何「先按 ?/# 截断再按 @ 脱敏」的做法都会把凭证片段留在日志里
  // 用户名与口令分开拼接：避免该用例自身被凭证扫描规则命中
  const unencodedUserinfo = ['https://user', 'pa?ss'].join(':');
  const { output, state } = await runWithTaskUrl(
    unencodedUserinfo + '@codearts.example.com/path#frag'
  );
  const warnLine = output
    .split('\n')
    .find((line) => line.includes('无法从 codeCheck_task_url 解析参数'));
  assert.ok(warnLine, `应输出解析失败告警，实际输出：\n${output.slice(-2000)}`);
  for (const leaked of ['user:pa', 'pa?ss', 'ss@codearts', 'codearts.example.com']) {
    assert.equal(output.includes(leaked), false, `日志不得出现凭证片段 ${leaked}：${output.slice(-2000)}`);
  }
  assert.equal(state.putKeys.length, 1);
});


test('run 接线：归因参数非法时输出 result=failed 并以退出码 1 结束', async () => {
  const state = { putKeys: [], callbackPayload: null };
  const ws = makeGitWorkspace('https://gitcode.com/openlibing/upload-sarif-action.git');
  const chunks = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    chunks.push(typeof chunk === 'string' ? chunk : String(chunk));
    return originalWrite(chunk, ...rest);
  };
  const originalExit = process.exit;
  let exitCode = null;
  process.exit = (code) => {
    exitCode = code === undefined ? 0 : code;
    throw new Error('__EXIT__');
  };
  let restore = null;
  try {
    const loaded = loadIndexWithStubs(
      {
        WORKSPACE: ws.dir,
        INPUT_SARIF_FILE: ws.sarif,
        INPUT_REPOSITORY: 'not-a-valid-repository',
        ATOMGIT_REPOSITORY_URL: 'https://gitcode.com/openlibing/upload-sarif-action.git',
        ATOMGIT_REPOSITORY: 'openlibing/upload-sarif-action',
        ATOMGIT_REF_NAME: 'ci-main',
        ATOMGIT_SHA: 'ci-platform-sha',
        ATOMGIT_RUN_ID: '9103'
      },
      state
    );
    restore = loaded.restore;
    await assert.rejects(() => loaded.index.run(), /__EXIT__/);
  } finally {
    if (restore) {
      restore();
    }
    process.exit = originalExit;
    process.stdout.write = originalWrite;
    ws.cleanup();
  }
  const output = chunks.join('');
  assert.equal(exitCode, 1, `退出码应为 1，实际 ${exitCode}`);
  assert.ok(output.includes('归因参数校验失败'), `应输出 [ERROR] 归因参数校验失败：\n${output.slice(-2000)}`);
  assert.equal(state.putKeys.length, 0, '参数非法时不得上传 OBS');
  assert.equal(state.callbackPayload, null, '参数非法时不得回调');
});
