'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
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

test('ref 显式（tag）：解析为所属分支后上报', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/v1.0.2': new Error('not a branch'),
        'rev-parse --verify --quiet refs/remotes/origin/v1.0.2': new Error('not a remote branch'),
        'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': 'refs/remotes/origin/master c1',
        'rev-parse --is-shallow-repository': 'false',
        'rev-parse HEAD': 'c1'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'v1.0.2' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branch, 'master');
      assert.equal(res.commitId, 'c1');
    }
  );
});

test('产物模式（无 .git）：ref 为 40 位 sha 时作为 branch 与 commitId', () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  withWorkspace(
    () => {},
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: sha },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({}),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRoot, '');
      assert.equal(res.branch, sha);
      assert.equal(res.commitId, sha);
      assert.equal(res.commitSource, 'ref');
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

test('多仓 mode：detached HEAD + 精确 tag 时解析为所属分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': 'HEAD',
        'describe --tags --exact-match': 'v1.0.2',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/v1.0.2': new Error('not a branch'),
        'rev-parse --verify --quiet refs/remotes/origin/v1.0.2': new Error('not a remote branch'),
        'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': 'refs/remotes/origin/master c1',
        'rev-parse --is-shallow-repository': 'false',
        'rev-parse HEAD': 'c1'
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branch, 'master');
      assert.equal(res.commitId, 'c1');
    }
  );
});

test('多仓 mode：detached HEAD 无 tag 时用短 sha 解析所属分支', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/other.git',
        'rev-parse --abbrev-ref HEAD': 'HEAD',
        'describe --tags --exact-match': new Error('no tag'),
        'rev-parse --short HEAD': '47730efd',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/47730efd': new Error('not a branch'),
        'rev-parse --verify --quiet refs/remotes/origin/47730efd': new Error('not a remote branch'),
        'rev-parse --verify --quiet 47730efd^{commit}': 'c9',
        'for-each-ref --contains c9 --format=%(refname) %(objectname) refs/remotes/': 'refs/remotes/origin/dev c9',
        'rev-parse --is-shallow-repository': 'false',
        'rev-parse HEAD': 'c9'
      });
      const res = resolveAttribution({
        inputs: {},
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branch, 'dev');
    }
  );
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

test('扫描根即目标仓且 ref 无法解析到分支（默认分支也不可得）：按声明值上报并告警', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/c1': new Error('no branch'),
        'rev-parse --verify --quiet refs/remotes/origin/c1': new Error('no remote branch'),
        'rev-parse --verify --quiet c1^{commit}': 'c1',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': '',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/heads/': '',
        'rev-parse --is-shallow-repository': 'false',
        'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symref'),
        'ls-remote --symref origin HEAD': new Error('offline'),
        'rev-parse --verify --quiet refs/heads/main': new Error('no main'),
        'rev-parse --verify --quiet refs/heads/master': new Error('no master'),
        'ls-remote --heads origin': new Error('offline'),
        'rev-parse HEAD': 'c1'
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'c1' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: run
        })
      );
      assert.equal(result.gitRootRelation, 'target');
      // 扫描根就是目标仓：不借流水线仓（CI 仓）的分支冒充，按声明值上报
      assert.equal(result.branch, 'c1');
      assert.notEqual(result.branch, PLATFORM.branch);
      const warn = logs.find((line) => line.startsWith('[WARN]') && line.includes('未能解析到所属分支'));
      assert.ok(warn, '解析失败必须告警');
      assert.match(warn, /按声明值上报/);
    }
  );
});

test('单仓且 ref 无法解析到分支（默认分支也不可得）：回落平台分支并告警', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.repoUrl,
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/c1': new Error('no branch'),
        'rev-parse --verify --quiet refs/remotes/origin/c1': new Error('no remote branch'),
        'rev-parse --verify --quiet c1^{commit}': 'c1',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': '',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/heads/': '',
        'rev-parse --is-shallow-repository': 'false',
        'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symref'),
        'ls-remote --symref origin HEAD': new Error('offline'),
        'rev-parse --verify --quiet refs/heads/main': new Error('no main'),
        'rev-parse --verify --quiet refs/heads/master': new Error('no master'),
        'ls-remote --heads origin': new Error('offline')
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { ref: 'c1' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: run
        })
      );
      assert.equal(result.gitRootRelation, 'platform');
      // 单仓：平台分支与扫描根同仓，回落语义成立
      assert.equal(result.branch, PLATFORM.branch);
      const warn = logs.find((line) => line.startsWith('[WARN]') && line.includes('未能解析到所属分支'));
      assert.ok(warn, '解析失败必须告警');
      assert.match(warn, /已回落平台分支/);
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
      assert.equal(res.branch, 'master'); // 按声明值，不解析成 CI 仓默认分支
      assert.equal(res.commitId, PLATFORM.commitId); // 不取 CI 仓 HEAD
      assert.equal(res.commitSource, 'platform');
    }
  );
});

test('产物模式（CI 仓被 checkout）+ ref 为 40 位 sha：branch/commitId 均取该 sha', () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/ci.git',
        'rev-parse HEAD': 'ci-head-should-not-be-used'
      });
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: sha },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.branch, sha);
      assert.equal(res.commitId, sha);
      assert.equal(res.commitSource, 'ref');
    }
  );
});

/** 用桩 fs 重新加载 attribution 模块，覆盖文件系统异常分支 */
function loadAttributionWithFs(overrides) {
  const Module = require('module');
  const realFs = require('fs');
  const stub = Object.assign({}, realFs, overrides);
  const target = require.resolve('../src/utils/attribution');
  const original = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'fs') {
      return stub;
    }
    return original.call(this, request, parent, isMain);
  };
  delete require.cache[target];
  try {
    return require(target);
  } finally {
    Module._load = original;
    delete require.cache[target];
  }
}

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
      const run = makeRunner({ 'remote get-url origin': PLATFORM.repoUrl });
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
      assert.equal(result.branch, 'release/2026.11');
      assert.equal(result.commitId, PLATFORM.commitId);
      assert.equal(result.commitSource, 'platform');
      const warn = logs.find((line) => line.startsWith('[WARN]') && line.includes('不是 40 位提交 SHA'));
      assert.ok(warn, '产物模式只填分支必须告警');
      assert.match(warn, /回落平台 sha/);
      assert.match(warn, /如需精确归因请填 40 位 sha/);
      assert.match(warn, /repo-a/);
      assert.equal(warn.includes('是分支名'), false, '文案不得断言 ref 一定是分支名');
    }
  );
});

test('产物模式只传合法 tag：同样告警且文案不断言是分支名', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({ 'remote get-url origin': PLATFORM.repoUrl });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: {
            repository: 'https://gitcode.com/openlibing/repo-a.git',
            ref: 'v1.0.3'
          },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: makeRunner({})
        })
      );
      assert.equal(result.gitRootRelation, 'other');
      assert.equal(result.branch, 'v1.0.3');
      assert.equal(result.commitId, PLATFORM.commitId);
      const warn = logs.find((line) => line.startsWith('[WARN]') && line.includes('不是 40 位提交 SHA'));
      assert.ok(warn, '产物模式传 tag 同样必须告警');
      assert.match(warn, /tag/);
      assert.equal(warn.includes('是分支名'), false, '文案不得断言 ref 一定是分支名');
    }
  );
});

test('单仓模式显式 ref（tag）：按所属分支归因', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': PLATFORM.repoUrl,
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/v1.0.2': new Error('not a branch'),
        'rev-parse --verify --quiet refs/remotes/origin/v1.0.2': new Error('not a remote branch'),
        'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
        'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': 'refs/remotes/origin/master c1',
        'rev-parse --is-shallow-repository': 'false'
      });
      const res = resolveAttribution({
        inputs: { ref: 'v1.0.2' },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run,
        netRun: run
      });
      assert.equal(res.gitRootRelation, 'platform');
      assert.equal(res.branch, 'master');
      // 单仓缺省 commitId 仍是平台 sha（不因解析分支而变化）
      assert.equal(res.commitId, PLATFORM.commitId);
    }
  );
});

test('扫描根即目标仓：ref 解析出的提交与 HEAD 不一致时告警，commitId 仍取 HEAD', () => {
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const run = makeRunner({
        'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
        remote: 'origin',
        'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
        'rev-parse --verify --quiet refs/heads/v1.0.2': new Error('not a branch'),
        'rev-parse --verify --quiet refs/remotes/origin/v1.0.2': new Error('not a remote branch'),
        'rev-parse --verify --quiet v1.0.2^{commit}': 'tag-commit-sha',
        'for-each-ref --contains tag-commit-sha --format=%(refname) %(objectname) refs/remotes/':
          'refs/remotes/origin/master tag-commit-sha',
        'rev-parse --is-shallow-repository': 'false',
        'rev-parse HEAD': 'scan-head-sha'
      });
      const { result, logs } = captureLogs(() =>
        resolveAttribution({
          inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: 'v1.0.2' },
          workspace: dir,
          isGitHub: false,
          platform: PLATFORM,
          run,
          netRun: run
        })
      );
      assert.equal(result.gitRootRelation, 'target');
      assert.equal(result.branch, 'master');
      assert.equal(result.commitId, 'scan-head-sha');
      assert.equal(result.commitSource, 'scan-root');
      const warn = logs.find((line) => line.includes('与扫描根 HEAD'));
      assert.ok(warn, 'ref 解析出的提交与 HEAD 不一致必须告警');
      assert.match(warn, /tag-commit-sha/);
      assert.match(warn, /scan-head-sha/);
    }
  );
});

test('单仓模式显式 ref（40 位 sha）：commitId 优先取该 sha', () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { ref: sha },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({ 'remote get-url origin': PLATFORM.repoUrl }),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRootRelation, 'platform');
      assert.equal(res.commitId, sha);
      assert.equal(res.commitSource, 'ref');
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

test('目标仓工作副本但 HEAD 不可用：commitId 回落 ref 的 40 位 sha', () => {
  const sha = '47730efd5742287fdc25d9d3b0a1839cb6951f07';
  withWorkspace(
    (dir) => {
      fs.mkdirSync(path.join(dir, '.git'));
    },
    (dir) => {
      const res = resolveAttribution({
        inputs: { repository: 'https://gitcode.com/openlibing/repo-a.git', ref: sha },
        workspace: dir,
        isGitHub: false,
        platform: PLATFORM,
        run: makeRunner({
          'remote get-url origin': 'https://gitcode.com/openlibing/repo-a.git',
          'rev-parse HEAD': new Error('no HEAD yet')
        }),
        netRun: makeRunner({})
      });
      assert.equal(res.gitRootRelation, 'target');
      assert.equal(res.commitId, sha);
      assert.equal(res.commitSource, 'ref');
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
