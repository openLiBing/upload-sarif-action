'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const Module = require('module');
const os = require('os');
const path = require('path');

const { resolveAttribution, findGitRoot, isWithinWorkspace, normalizePathInput, isFullSha } = require('../src/utils/attribution');

const PLATFORM = {
  repoUrl: 'https://gitcode.com/openlibing/ci.git',
  branch: 'ci-main',
  commitId: 'ci-commit-sha',
  repoName: 'ci',
  repo: 'openlibing/ci'
};

/** 构造 git 执行器：按 "args join(' ')" 命中，未命中即抛错（模拟命令失败） */
function makeRunner(map) {
  return (args) => {
    const key = args.join(' ');
    if (!Object.prototype.hasOwnProperty.call(map, key)) {
      throw new Error(`unexpected git: ${key}`);
    }
    const value = map[key];
    if (value instanceof Error) {
      throw value;
    }
    return typeof value === 'function' ? value(args) : value;
  };
}

/** 以桩 fs 加载 attribution.js，用于覆盖文件系统异常分支 */
function loadAttributionWithFs(fsOverrides) {
  const attributionPath = require.resolve('../src/utils/attribution');
  const realFs = require('fs');
  const originalLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (!isMain && (request === 'fs' || request === 'node:fs')) {
      return { ...realFs, ...fsOverrides };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[attributionPath];
    return require(attributionPath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[attributionPath];
  }
}

function withWorkspace(setup, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sarif-attribution-'));
  try {
    setup(dir);
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('normalizePathInput：空值 / "./" / "." 视同未提供', () => {
  assert.equal(normalizePathInput(''), '');
  assert.equal(normalizePathInput('./'), '');
  assert.equal(normalizePathInput('.'), '');
  assert.equal(normalizePathInput(' sub/repo '), 'sub/repo');
});

test('findGitRoot 与 isWithinWorkspace 基础行为', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'sub', '.git'), { recursive: true });
    },
    (dir) => {
      assert.equal(findGitRoot(dir), path.join(dir, 'sub'));
      assert.equal(isWithinWorkspace(path.join(dir, 'sub'), dir), true);
      assert.equal(isWithinWorkspace(path.join(dir, '..'), dir), false);
    }
  );
});

test('三输入全缺省：与平台上下文逐字段一致（单仓零回归）', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.repoUrl,
        'rev-parse HEAD': 'should-not-be-used'
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, false);
      assert.equal(res.repoUrl, PLATFORM.repoUrl);
      assert.equal(res.branch, PLATFORM.branch);
      assert.equal(res.commitId, PLATFORM.commitId);
      assert.equal(res.commitSource, 'platform');
      assert.equal(res.obsRepoName, PLATFORM.repoName);
    }
  );
});

test('repository 显式：repoUrl / OBS 仓名归因到目标仓，commitId 取扫描根 HEAD', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        'rev-parse HEAD': 'target-head-sha',
        'rev-parse --abbrev-ref HEAD': 'master'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, true);
      assert.equal(res.repoUrl, 'https://gitcode.com/openlibing/repo-a.git');
      assert.equal(res.obsRepoName, 'repo-a');
      assert.equal(res.branch, 'master');
      assert.equal(res.commitId, 'target-head-sha');
      assert.equal(res.commitSource, 'scan-root');
    }
  );
});

test('repository 短写（GitHub）：按平台 host 拼完整 URL', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({ 'rev-parse HEAD': 'h', 'rev-parse --abbrev-ref HEAD': 'main' });
      const res = resolveAttribution({
        inputs: { repository: 'openlibing/repo-a' },
        workspace: dir,
        isGitHub: true,
        platform: { ...PLATFORM, repoUrl: 'https://github.com/openlibing/ci', repo: 'openlibing/ci' },
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.repoUrl, 'https://github.com/openlibing/repo-a');
      assert.equal(res.obsRepoName, 'repo-a');
    }
  );
});

test('仅 path 显式不算多仓信号：branch / commitId 保持平台值', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'sub', '.git'), { recursive: true });
    },
    (dir) => {
      const run = makeRunner({ 'remote get-url origin': PLATFORM.repoUrl, 'rev-parse HEAD': 'x' });
      const res = resolveAttribution({
        inputs: { path: 'sub' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, false);
      assert.equal(res.scanRoot, path.join(dir, 'sub'));
      assert.equal(res.branch, PLATFORM.branch);
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});

test('扫描根 remote 与平台仓不同 → 判定多仓并从 git 推断分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': 'release/2026.11',
        'rev-parse HEAD': 'target-head'
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, true);
      assert.equal(res.branch, 'release/2026.11');
      assert.equal(res.commitId, 'target-head');
      // 未传 repository 时，repoUrl / OBS 仓名同样从扫描根 remote 推断，保证四段归因一致
      assert.equal(res.repoUrl, 'https://gitcode.com/openlibing/other.git');
      assert.equal(res.obsRepoName, 'other');
    }
  );
});

test('repository 形态非法 / path 不存在 / path 越界 均 fail-fast', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      assert.throws(
        () =>
          resolveAttribution({
            inputs: { repository: 'not a repo!' },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /repository 仅支持/
      );
      assert.throws(
        () =>
          resolveAttribution({
            inputs: { path: 'nope' },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /path 目录不存在/
      );
      const outsider = path.join(path.dirname(dir), `escape-${path.basename(dir)}`);
      fs.mkdirSync(outsider, { recursive: true });
      try {
        assert.throws(
          () =>
            resolveAttribution({
              inputs: { path: `../${path.basename(outsider)}` },
              workspace: dir,
              isGitHub: false,
              platform: PLATFORM,
              run: makeRunner({}),
              netRun: makeRunner({})
            }),
          /path 必须位于工作区内/
        );
      } finally {
        fs.rmSync(outsider, { recursive: true, force: true });
      }
    }
  );
});

test('repository 派生仓名非法时回落平台仓名', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/o/...' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({ 'rev-parse HEAD': 'h', 'rev-parse --abbrev-ref HEAD': 'main' }),
        netRun: makeRunner({})
      });
      assert.equal(res.obsRepoName, 'ci');
    }
  );
});

test('isFullSha 判定', () => {
  assert.equal(isFullSha('47730efd5742287fdc25d9d3b0a1839cb6951f07'), true);
  assert.equal(isFullSha('47730efd'), false);
  assert.equal(isFullSha(''), false);
});

test('多仓 mode：detached HEAD 且无法推断时回落平台分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': 'HEAD',
        'describe --tags --exact-match': new Error('no tag'),
        'rev-parse --short HEAD': new Error('no short sha'),
        'rev-parse HEAD': new Error('no head')
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branch, PLATFORM.branch);
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});

test('path 超长直接报错', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      assert.throws(
        () =>
          resolveAttribution({
            inputs: { path: 'a'.repeat(600) },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /path 过长/
      );
    }
  );
});

test('读取 remote 失败时按单仓处理并回落平台值', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({ 'remote get-url origin': new Error('no remote') });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.multiRepo, false);
      assert.equal(res.repoUrl, PLATFORM.repoUrl);
    }
  );
});

test('path 指向文件时报错（不是目录）', () => {
  withWorkspace(
    (dir) => {
      fs.writeFileSync(path.join(dir, 'file.txt'), 'x');
    },
    (dir) => {
      assert.throws(
        () =>
          resolveAttribution({
            inputs: { path: 'file.txt' },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /path 不是目录/
      );
    }
  );
});

test('非法 ref：告警并回落平台分支，不进入解析', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'a..b' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({ 'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git', 'rev-parse HEAD': 'h' }),
        netRun: makeRunner({})
      });
      assert.equal(res.branch, PLATFORM.branch);
    }
  );
});

test('多仓 mode：git 分支采集失败时回落平台分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': new Error('broken'),
        'describe --tags --exact-match': new Error('broken'),
        'rev-parse --short HEAD': new Error('broken'),
        'rev-parse HEAD': new Error('broken')
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branch, PLATFORM.branch);
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});

test('findGitRoot：跳过 node_modules 等无关目录', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'a', 'node_modules'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'b', '.git'), { recursive: true });
    },
    (dir) => {
      assert.equal(findGitRoot(dir), path.join(dir, 'b'));
    }
  );
});

test('findGitRoot：多层目录下跳过 node_modules 并命中深层 .git；空目录返回空串', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'a', 'node_modules'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'a', 'x'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'b', 'b2', '.git'), { recursive: true });
    },
    (dir) => {
      assert.equal(findGitRoot(dir), path.join(dir, 'b', 'b2'));
    }
  );
  withWorkspace(
    () => {},
    (dir) => {
      assert.equal(findGitRoot(dir), '');
    }
  );
});

test('产物模式（CI 仓被 checkout）：不拿 CI 仓 HEAD/分支冒充目标仓归因', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        // 扫描根 remote = CI 仓，与显式 repository 不一致
        'remote get-url origin': 'https://gitcode.com/openlibing/ci.git',
        'rev-parse HEAD': 'ci-head-should-not-be-used'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'master' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.gitRoot, dir);
      assert.equal(res.gitRootRelation, 'other');
      // 产物模式无目标仓工作副本：ref 无法本地校验，按声明值上报（不借用 CI 仓 HEAD/分支）
      assert.equal(res.skipReport, false);
      assert.equal(res.branch, 'master');
      assert.equal(res.commitId, PLATFORM.commitId);
      assert.equal(res.commitSource, 'platform');
    }
  );
});

test('fs 异常：existsSync 抛错按无 .git 处理', () => {
  withWorkspace(
    () => {},
    (dir) => {
      const mod = loadAttributionWithFs({
        existsSync() {
          throw new Error('EACCES');
        }
      });
      const res = mod.resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({}),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRoot, '');
    }
  );
});

test('fs 异常：readdirSync 抛错时跳过该目录继续查找', () => {
  withWorkspace(
    () => {},
    (dir) => {
      const mod = loadAttributionWithFs({
        readdirSync() {
          throw new Error('EACCES');
        }
      });
      const res = mod.resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({}),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRoot, '');
    }
  );
});

test('path realpath 失败时 fail-fast', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, 'sub'));
    },
    (dir) => {
      const mod = loadAttributionWithFs({
        realpathSync() {
          throw new Error('ELOOP');
        }
      });
      assert.throws(
        () =>
          mod.resolveAttribution({
            inputs: { path: 'sub' },
            workspace: dir,
            isGitHub: false,
            platform: PLATFORM,
            run: makeRunner({}),
            netRun: makeRunner({})
          }),
        /path 无法解析/
      );
    }
  );
});

/** 捕获运行期日志，用于断言日志脱敏与告警文案 */
function captureLogs(fn) {
  const logs = [];
  const original = console.log;
  console.log = (...args) => {
    logs.push(args.map((item) => String(item)).join(' '));
  };
  try {
    return { result: fn(), logs };
  } finally {
    console.log = original;
  }
}

test('跨主机同路径仓：host 参与身份比较，不把工作副本当成目标仓', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        'rev-parse HEAD': 'gitcode-head-should-not-be-used'
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository: 'https://github.com/openlibing/repo-a.git' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      assert.equal(result.gitRootRelation, 'other');
      // 回调仍是目标仓（GitHub）地址，但 commitId/branch 不借用 GitCode 同名仓的值
      assert.equal(result.repoUrl, 'https://github.com/openlibing/repo-a.git');
      assert.equal(result.branch, PLATFORM.branch);
      assert.equal(result.commitId, PLATFORM.commitId);
      assert.equal(result.commitSource, 'platform');
      assert.ok(logs.some((line) => line.includes('不是目标仓工作副本')));
    }
  );
});

test('同主机同路径：判定为目标仓工作副本（target）', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        'rev-parse HEAD': 'target-head'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: makeRunner({})
      });
      assert.equal(res.gitRootRelation, 'target');
      assert.equal(res.commitId, 'target-head');
      assert.equal(res.commitSource, 'scan-root');
    }
  );
});

test('产物模式未传 ref：branch/commitId 取自流水线上下文并显式告警', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({ 'remote get-url origin': 'https://gitcode.com/openlibing/ci.git' });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      assert.equal(result.gitRootRelation, 'other');
      assert.equal(result.branch, PLATFORM.branch);
      assert.equal(result.commitId, PLATFORM.commitId);
      const warn = logs.find((line) => line.includes('未传 ref'));
      assert.ok(warn, '产物模式未传 ref 必须显式告警');
      assert.match(warn, /取自流水线仓上下文/);
      assert.match(warn, /repo-a/);
    }
  );
});

test('产物模式只填分支名：branch 按声明值上报，commitId 回落平台 sha 并告警', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.repoUrl,
        'rev-parse --verify --quiet refs/heads/release/2026.11': 'abc123'
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: {
            repository: 'https://gitcode.com/openlibing/repo-a.git',
            ref: 'release/2026.11'
          },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      assert.equal(result.gitRootRelation, 'other');
      assert.equal(result.skipReport, false);
      assert.equal(result.branch, 'release/2026.11');
      assert.equal(result.commitId, PLATFORM.commitId);
      assert.equal(result.commitSource, 'platform');
      const warn = logs.find((line) => line.startsWith('[WARN]') && line.includes('产物模式无目标仓工作副本'));
      assert.ok(warn, '产物模式只填分支必须告警');
      assert.match(warn, /commitId 回落平台 sha/);
      assert.match(warn, /repo-a/);
    }
  );
});

test('日志脱敏：仓库地址与 remote 中的内嵌凭证不进入日志', () => {
  const creds = ['oauth2', 'TOKEN_VALUE'].join(':');
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const remoteUrl = `https://${creds}@gitcode.com/openlibing/ci.git`;
      const repository = `https://${creds}@gitcode.com/openlibing/repo-a.git`;
      const run = makeRunner({ 'remote get-url origin': remoteUrl });
      const { logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      const joined = logs.join('\n');
      assert.ok(joined.includes('[repo]'), '应输出 repo 日志');
      assert.ok(joined.includes('不是目标仓工作副本'), '应输出工作副本不匹配告警');
      assert.equal(joined.includes(creds), false, `日志不得包含凭证：\n${joined}`);
    }
  );
});

test('obsOwner：多仓模式取目标仓 owner，单仓模式为空', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const multi = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/OpenLibing/repo-a.git' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({
          'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
          'rev-parse HEAD': 'h'
        }),
        netRun: makeRunner({})
      });
      assert.equal(multi.obsOwner, 'openlibing');
      const single = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({ 'remote get-url origin': PLATFORM.repoUrl }),
        netRun: makeRunner({})
      });
      assert.equal(single.obsOwner, '');
    }
  );
});


test('ref 为 tag：跳过上报并告警（不推断所属分支）', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.repoUrl,
        'rev-parse --verify --quiet refs/heads/v1.0.3': new Error('not a branch'),
        remote: 'origin',
        'rev-parse --verify --quiet refs/remotes/origin/v1.0.3': new Error('not a remote branch')
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { ref: 'v1.0.3' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run
        })
      );
      assert.equal(result.skipReport, true);
      assert.equal(result.branch, PLATFORM.branch);
      const warn = logs.find((line) => line.includes('不是本地可见的分支名'));
      assert.ok(warn, 'tag 必须告警');
      assert.match(warn, /跳过上报/);
      assert.match(warn, /请改填分支名/);
    }
  );
});

test('ref 为 40 位 sha：跳过上报并告警', () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.repoUrl,
        [`rev-parse --verify --quiet refs/heads/${sha}`]: new Error('not a branch'),
        remote: 'origin',
        [`rev-parse --verify --quiet refs/remotes/origin/${sha}`]: new Error('not a remote branch')
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { ref: sha },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run
        })
      );
      assert.equal(result.skipReport, true);
      assert.equal(result.commitId, PLATFORM.commitId);
      assert.equal(result.commitSource, 'platform');
      assert.ok(logs.some((line) => line.includes('是 40 位 commitId')));
    }
  );
});

test('ref 为本地分支名：原样上报，不跳过', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.repoUrl,
        'rev-parse --verify --quiet refs/heads/release_2026': 'abc123'
      });
      const res = resolveAttribution({
        inputs: { ref: 'release_2026' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run
      });
      assert.equal(res.skipReport, false);
      assert.equal(res.branch, 'release_2026');
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});

test('远程分支名（refs/remotes/<remote>/<ref>）同样按分支名上报', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.repoUrl,
        'rev-parse --verify --quiet refs/heads/release_2026': new Error('no local branch'),
        remote: 'origin',
        'rev-parse --verify --quiet refs/remotes/origin/release_2026': 'abc123'
      });
      const res = resolveAttribution({
        inputs: { ref: 'release_2026' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run
      });
      assert.equal(res.skipReport, false);
      assert.equal(res.branch, 'release_2026');
    }
  );
});

test('多仓 target 且 detached HEAD 未传 ref：回落平台分支并告警', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        'rev-parse --abbrev-ref HEAD': 'HEAD',
        'rev-parse HEAD': 'target-head'
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run
        })
      );
      assert.equal(result.gitRootRelation, 'target');
      assert.equal(result.branch, PLATFORM.branch);
      assert.equal(result.commitId, 'target-head');
      assert.ok(logs.some((line) => line.includes('detached HEAD') && line.includes('回落平台分支')));
    }
  );
});


test('产物模式传 tag 名：无工作副本无法校验，按声明值上报并告警', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: {
            repository: 'https://gitcode.com/openlibing/repo-a.git',
            ref: 'v1.0.3'
          },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run: makeRunner({ 'remote get-url origin': PLATFORM.repoUrl })
        })
      );
      assert.equal(result.gitRootRelation, 'other');
      assert.equal(result.skipReport, false);
      assert.equal(result.branch, 'v1.0.3');
      const warn = logs.find((line) => line.includes('无法本地校验是否为分支'));
      assert.ok(warn, '产物模式无法校验 ref 必须告警');
      assert.match(warn, /按声明值上报/);
    }
  );
});

test('无 .git（none）且显式传分支名：按声明值上报，不跳过', () => {
  withWorkspace(
    () => {},
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'release' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({})
      });
      assert.equal(res.gitRootRelation, 'none');
      assert.equal(res.skipReport, false);
      assert.equal(res.branch, 'release');
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});
