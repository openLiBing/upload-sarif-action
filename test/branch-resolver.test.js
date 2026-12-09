'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  isSafeRef,
  parseContainingRefs,
  pickBranch,
  resolveBranchForRef,
  matchBranchRef,
  isShallowRepository
} = require('../src/utils/branchResolver');

/** 构造 git 执行器：按 "args join(' ')" 命中，未命中即抛错（模拟命令失败） */
function makeRunner(map) {
  const calls = [];
  const runner = (args) => {
    const key = args.join(' ');
    calls.push(key);
    if (!Object.prototype.hasOwnProperty.call(map, key)) {
      throw new Error(`unexpected git: ${key}`);
    }
    const value = map[key];
    if (value instanceof Error) {
      throw value;
    }
    return typeof value === 'function' ? value(args) : value;
  };
  runner.calls = calls;
  return runner;
}

const BASE = {
  remote: 'origin',
  'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream')
};

test('isSafeRef 放行合法 ref、拒绝注入与不可见字符', () => {
  assert.equal(isSafeRef('master'), true);
  assert.equal(isSafeRef('release/2026.11'), true);
  assert.equal(isSafeRef('中文分支'), true);
  assert.equal(isSafeRef('v1.0.2'), true);
  assert.equal(isSafeRef('a..b'), false);
  assert.equal(isSafeRef('a~1'), false);
  assert.equal(isSafeRef('a^1'), false);
  assert.equal(isSafeRef('a:b'), false);
  assert.equal(isSafeRef('a?b'), false);
  assert.equal(isSafeRef('a*b'), false);
  assert.equal(isSafeRef('a[b'), false);
  assert.equal(isSafeRef('a\\b'), false);
  assert.equal(isSafeRef('-x'), false);
  assert.equal(isSafeRef('a b'), false);
  assert.equal(isSafeRef('a\u200bb'), false);
  assert.equal(isSafeRef('a.lock'), false);
  assert.equal(isSafeRef('/a'), false);
  assert.equal(isSafeRef('a//b'), false);
  assert.equal(isSafeRef('@'), false);
  assert.equal(isSafeRef(''), false);
});

test('pickBranch 三级选取：顶端命中 → 默认分支 → 字典序', () => {
  assert.deepEqual(pickBranch(['master', 'release'], ['master', 'release'], 'master'), {
    branch: 'master',
    source: 'tip-match'
  });
  assert.deepEqual(pickBranch(['dev', 'release'], ['release'], 'master'), {
    branch: 'release',
    source: 'tip-match'
  });
  assert.deepEqual(pickBranch(['dev', 'master'], [], 'master'), { branch: 'master', source: 'default-branch' });
  assert.deepEqual(pickBranch(['dev', 'feat'], [], 'master'), { branch: 'dev', source: 'lexicographic' });
  assert.equal(pickBranch([], [], 'master'), null);
});

test('parseContainingRefs 优先指定远程、排除 HEAD、按分支名去重', () => {
  const stdout = [
    'refs/remotes/origin/master c1',
    'refs/remotes/origin/release c2',
    'refs/remotes/upstream/dev c1',
    'refs/remotes/origin/HEAD c1'
  ].join('\n');
  const refs = parseContainingRefs(stdout, 'origin', ['origin', 'upstream']);
  assert.deepEqual(refs.map((item) => item.name), ['master', 'release']);
  assert.deepEqual(refs.map((item) => item.sha), ['c1', 'c2']);

  const local = parseContainingRefs('refs/heads/main c9', 'origin', ['origin']);
  assert.deepEqual(local, [{ name: 'main', sha: 'c9' }]);
});

test('resolveBranchForRef 分支形态：直接返回且不触发网络', () => {
  const run = makeRunner({
    ...BASE,
    'rev-parse --verify --quiet refs/heads/master': 'sha-master',
    'rev-parse --verify --quiet master^{commit}': 'sha-master'
  });
  const netRun = makeRunner({});
  const res = resolveBranchForRef('/repo', 'master', run, netRun);
  assert.equal(res.branch, 'master');
  assert.equal(res.source, 'ref-branch');
  assert.equal(res.commit, 'sha-master');
  assert.equal(netRun.calls.length, 0);
});

test('resolveBranchForRef tag 形态：分支顶端命中优先默认分支', () => {
  const run = makeRunner({
    ...BASE,
    'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/':
      'refs/remotes/origin/master c1\nrefs/remotes/origin/release c2',
    'rev-parse --is-shallow-repository': 'false'
  });
  const res = resolveBranchForRef('/repo', 'v1.0.2', run, makeRunner({}), 'master');
  assert.equal(res.branch, 'master');
  assert.equal(res.source, 'tip-match');
  assert.equal(res.commit, 'c1');
  assert.deepEqual(res.candidates, ['master', 'release']);
});

test('resolveBranchForRef：非顶端命中时回落默认分支', () => {
  const run = makeRunner({
    ...BASE,
    'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/':
      'refs/remotes/origin/master c2\nrefs/remotes/origin/dev c3',
    'rev-parse --is-shallow-repository': 'false'
  });
  const res = resolveBranchForRef('/repo', 'v1.0.2', run, makeRunner({}), 'master');
  assert.equal(res.branch, 'master');
  assert.equal(res.source, 'default-branch');
});

test('resolveBranchForRef：默认分支不在候选时取字典序首个', () => {
  const run = makeRunner({
    ...BASE,
    'rev-parse --verify --quiet 47730efd^{commit}': 'c1',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/':
      'refs/remotes/origin/dev c2\nrefs/remotes/origin/feat c3',
    'rev-parse --is-shallow-repository': 'false'
  });
  const res = resolveBranchForRef('/repo', '47730efd', run, makeRunner({}), 'master');
  assert.equal(res.branch, 'dev');
  assert.equal(res.source, 'lexicographic');
});

test('resolveBranchForRef：无包含分支时回落默认分支并给出原因', () => {
  const run = makeRunner({
    ...BASE,
    'rev-parse --verify --quiet deadbeef^{commit}': 'c1',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': '',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/heads/': '',
    'rev-parse --is-shallow-repository': 'false'
  });
  const res = resolveBranchForRef('/repo', 'deadbeef', run, makeRunner({}), 'master');
  assert.equal(res.branch, 'master');
  assert.equal(res.source, 'fallback-default');
  assert.match(res.reason, /无包含该提交的分支/);
});

test('resolveBranchForRef：默认分支也取不到时 branch=null（调用方保留原值）', () => {
  const run = makeRunner({
    ...BASE,
    'rev-parse --verify --quiet deadbeef^{commit}': 'c1',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': '',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/heads/': '',
    'rev-parse --is-shallow-repository': 'false'
  });
  const res = resolveBranchForRef('/repo', 'deadbeef', run, makeRunner({}), '');
  assert.equal(res.branch, null);
  assert.equal(res.source, 'unresolvable');
});

test('resolveBranchForRef：浅克隆补历史成功后重查候选', () => {
  let forEachCount = 0;
  const run = makeRunner({
    ...BASE,
    'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': () => {
      forEachCount += 1;
      return forEachCount === 1 ? '' : 'refs/remotes/origin/master c1';
    },
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/heads/': '',
    'rev-parse --is-shallow-repository': 'true',
    'fetch --unshallow --no-tags --no-write-fetch-head origin': ''
  });
  const res = resolveBranchForRef('/repo', 'v1.0.2', run, run, 'master');
  assert.equal(res.branch, 'master');
  assert.equal(res.source, 'tip-match');
  assert.equal(res.degraded, undefined);
});

test('resolveBranchForRef：浅克隆补历史失败时置 degraded 并告警降级', () => {
  const run = makeRunner({
    ...BASE,
    'rev-parse --verify --quiet v1.0.2^{commit}': 'c1',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': '',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/heads/': '',
    'rev-parse --is-shallow-repository': 'true',
    'fetch --unshallow --no-tags --no-write-fetch-head origin': new Error('network down')
  });
  const res = resolveBranchForRef('/repo', 'v1.0.2', run, run, 'master');
  assert.equal(res.branch, 'master');
  assert.equal(res.source, 'fallback-default');
  assert.equal(res.degraded, true);
});

test('matchBranchRef 支持远程前缀形态（origin/feat/x）', () => {
  const run = makeRunner({
    'rev-parse --verify --quiet refs/heads/origin/feat/x': new Error('not a local branch'),
    'rev-parse --verify --quiet refs/remotes/origin/feat/x': 'sha-x'
  });
  const res = matchBranchRef('/repo', 'origin/feat/x', run, ['origin'], 'origin');
  assert.deepEqual(res, { branch: 'feat/x', remote: 'origin', viaRemote: true });
});

test('isShallowRepository 兼容老 git（命令失败按非浅克隆处理）', () => {
  assert.equal(isShallowRepository('/repo', () => 'true'), true);
  assert.equal(isShallowRepository('/repo', () => 'false'), false);
  assert.equal(
    isShallowRepository('/repo', () => {
      throw new Error('unknown option');
    }),
    false
  );
});

test('resolveDefaultBranch：<remote>/HEAD 符号引用优先', () => {
  const { resolveDefaultBranch } = require('../src/utils/branchResolver');
  const run = makeRunner({ 'symbolic-ref --short refs/remotes/origin/HEAD': 'origin/main' });
  assert.equal(resolveDefaultBranch('/repo', run, makeRunner({}), 'origin'), 'main');
});

test('resolveDefaultBranch：无本地 HEAD 引用时用 ls-remote --symref', () => {
  const { resolveDefaultBranch } = require('../src/utils/branchResolver');
  const run = makeRunner({ 'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no ref') });
  const netRun = makeRunner({ 'ls-remote --symref origin HEAD': 'ref: refs/heads/trunk\tHEAD\nabc\tHEAD' });
  assert.equal(resolveDefaultBranch('/repo', run, netRun, 'origin'), 'trunk');
});

test('resolveDefaultBranch：网络失败时回落本地 main/master', () => {
  const { resolveDefaultBranch } = require('../src/utils/branchResolver');
  const run = makeRunner({
    'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no ref'),
    'rev-parse --verify --quiet refs/heads/master': 'sha'
  });
  const netRun = makeRunner({ 'ls-remote --symref origin HEAD': new Error('offline') });
  assert.equal(resolveDefaultBranch('/repo', run, netRun, 'origin'), 'master');
});

test('resolveDefaultBranch：本地无分支时用 ls-remote --heads 兜底', () => {
  const { resolveDefaultBranch } = require('../src/utils/branchResolver');
  const run = makeRunner({
    'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no ref'),
    'rev-parse --verify --quiet refs/heads/main': new Error('no main'),
    'rev-parse --verify --quiet refs/heads/master': new Error('no master')
  });
  const netRun = makeRunner({
    'ls-remote --symref origin HEAD': new Error('offline'),
    'ls-remote --heads origin': 'a\trefs/heads/dev\nb\trefs/heads/master'
  });
  assert.equal(resolveDefaultBranch('/repo', run, netRun, 'origin'), 'master');
});

test('resolveDefaultBranch：全部探测失败返回空串', () => {
  const { resolveDefaultBranch } = require('../src/utils/branchResolver');
  const run = makeRunner({
    'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no ref'),
    'rev-parse --verify --quiet refs/heads/main': new Error('no main'),
    'rev-parse --verify --quiet refs/heads/master': new Error('no master')
  });
  const netRun = makeRunner({
    'ls-remote --symref origin HEAD': new Error('offline'),
    'ls-remote --heads origin': new Error('offline')
  });
  assert.equal(resolveDefaultBranch('/repo', run, netRun, 'origin'), '');
});

test('selectRemote：upstream 远程优先，否则 origin，再否则唯一/首个', () => {
  const { selectRemote } = require('../src/utils/branchResolver');
  const run = makeRunner({ 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': 'team/main' });
  assert.equal(selectRemote('/repo', run, ['origin', 'team']), 'team');
  assert.equal(selectRemote('/repo', makeRunner({}), ['origin', 'team']), 'origin');
  assert.equal(selectRemote('/repo', makeRunner({}), ['only']), 'only');
  assert.equal(selectRemote('/repo', makeRunner({}), []), 'origin');
});

test('listRemotes 过滤非法远程名', () => {
  const { listRemotes } = require('../src/utils/branchResolver');
  const run = makeRunner({ remote: 'origin\n--upload-pack=evil\nupstream' });
  assert.deepEqual(listRemotes('/repo', run), ['origin', 'upstream']);
});

test('execGit/runGit 真实调用：成功取版本，失败抛错；runGitNetwork 同样可用', () => {
  const { execGit, runGit, runGitNetwork } = require('../src/utils/branchResolver');
  const repo = require('path').resolve(__dirname, '..');
  assert.match(execGit(['--version'], { cwd: repo }), /git version/);
  assert.throws(() => execGit(['rev-parse', '--verify', '--quiet', 'definitely-not-a-ref'], { cwd: repo }));
  assert.match(runGit(['--version'], repo), /git version/);
  assert.match(runGitNetwork(['--version'], repo), /git version/);
});

test('parseContainingRefs 兼容畸形行与未知远程名', () => {
  const { parseContainingRefs } = require('../src/utils/branchResolver');
  const stdout = ['refs/heads/only-name-without-sha', 'refs/tags/v1 x', 'refs/remotes/u/x/y c1'].join('\n');
  const refs = parseContainingRefs(stdout, 'origin', []);
  assert.deepEqual(refs, [{ name: 'x/y', sha: 'c1' }]);
});

test('listRemotes：git remote 失败时返回空数组', () => {
  const { listRemotes } = require('../src/utils/branchResolver');
  assert.deepEqual(listRemotes('/repo', () => { throw new Error('no git'); }), []);
});

test('resolveDefaultBranch：ls-remote 只列 main 时取 main；未知远程名返回空串', () => {
  const { resolveDefaultBranch } = require('../src/utils/branchResolver');
  const run = makeRunner({
    'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no ref'),
    'rev-parse --verify --quiet refs/heads/main': new Error('no main'),
    'rev-parse --verify --quiet refs/heads/master': new Error('no master')
  });
  const netRun = makeRunner({
    'ls-remote --symref origin HEAD': new Error('offline'),
    'ls-remote --heads origin': 'a\trefs/heads/dev\nb\trefs/heads/main'
  });
  assert.equal(resolveDefaultBranch('/repo', run, netRun, 'origin'), 'main');
  assert.equal(resolveDefaultBranch('/repo', makeRunner({}), makeRunner({}), ''), '');
});

test('matchBranchRef：空 ref 返回 null；未命中本地与远程前缀时按远程同名分支兜底', () => {
  const { matchBranchRef } = require('../src/utils/branchResolver');
  assert.equal(matchBranchRef('/repo', '', makeRunner({}), ['origin'], 'origin'), null);
  const run = makeRunner({
    'rev-parse --verify --quiet refs/heads/feat': new Error('not local'),
    'rev-parse --verify --quiet refs/remotes/origin/feat': 'sha-feat'
  });
  assert.deepEqual(matchBranchRef('/repo', 'feat', run, ['origin'], 'origin'), {
    branch: 'feat',
    remote: 'origin',
    viaRemote: true
  });
});

test('resolveBranchForRef：空 ref / 非法 ref / 无法解析提交且无默认分支', () => {
  const { resolveBranchForRef } = require('../src/utils/branchResolver');
  assert.equal(resolveBranchForRef('/repo', '', makeRunner({}), makeRunner({})).source, 'unresolvable');
  assert.equal(resolveBranchForRef('/repo', 'a..b', makeRunner({}), makeRunner({})).source, 'unresolvable');
  const run = makeRunner({
    remote: 'origin',
    'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
    'rev-parse --verify --quiet refs/heads/nope': new Error('no branch'),
    'rev-parse --verify --quiet refs/remotes/origin/nope': new Error('no remote branch'),
    'rev-parse --verify --quiet nope^{commit}': new Error('not a commit'),
    'symbolic-ref --short refs/remotes/origin/HEAD': new Error('no symref'),
    'ls-remote --symref origin HEAD': new Error('offline'),
    'rev-parse --verify --quiet refs/heads/main': new Error('no main'),
    'rev-parse --verify --quiet refs/heads/master': new Error('no master'),
    'ls-remote --heads origin': new Error('offline')
  });
  const res = resolveBranchForRef('/repo', 'nope', run, run);
  assert.equal(res.branch, null);
  assert.equal(res.source, 'unresolvable');
});

test('resolveBranchForRef：for-each-ref 抛错时回落默认分支', () => {
  const { resolveBranchForRef } = require('../src/utils/branchResolver');
  const run = makeRunner({
    remote: 'origin',
    'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
    'rev-parse --verify --quiet refs/heads/c1': new Error('no branch'),
    'rev-parse --verify --quiet refs/remotes/origin/c1': new Error('no remote branch'),
    'rev-parse --verify --quiet c1^{commit}': 'c1',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': new Error('boom')
  });
  const res = resolveBranchForRef('/repo', 'c1', run, run, 'master');
  assert.equal(res.branch, 'master');
  assert.equal(res.source, 'fallback-default');
});

test('resolveBranchForRef：分支形态取顶端提交失败时仍返回分支名', () => {
  const { resolveBranchForRef } = require('../src/utils/branchResolver');
  const run = makeRunner({
    remote: 'origin',
    'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
    'rev-parse --verify --quiet refs/heads/master': 'sha',
    'rev-parse --verify --quiet master^{commit}': new Error('tip failed')
  });
  const res = resolveBranchForRef('/repo', 'master', run, run);
  assert.equal(res.branch, 'master');
  assert.equal(res.commit, undefined);
});

test('resolveBranchForRef：补历史成功但重查失败时 degraded 并沿用旧候选', () => {
  const { resolveBranchForRef } = require('../src/utils/branchResolver');
  let queried = 0;
  const run = makeRunner({
    remote: 'origin',
    'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': new Error('no upstream'),
    'rev-parse --verify --quiet refs/heads/c1': new Error('no branch'),
    'rev-parse --verify --quiet refs/remotes/origin/c1': new Error('no remote branch'),
    'rev-parse --verify --quiet c1^{commit}': 'c1',
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/remotes/': () => {
      queried += 1;
      if (queried <= 2) {
        return '';
      }
      throw new Error('requery failed');
    },
    'for-each-ref --contains c1 --format=%(refname) %(objectname) refs/heads/': () => {
      queried += 1;
      if (queried <= 2) {
        return '';
      }
      throw new Error('requery failed');
    },
    'rev-parse --is-shallow-repository': 'true',
    'fetch --unshallow --no-tags --no-write-fetch-head origin': ''
  });
  const res = resolveBranchForRef('/repo', 'c1', run, run, 'master');
  assert.equal(res.degraded, true);
  assert.equal(res.branch, 'master');
});

test('logBranchResolution 覆盖各级日志分支', () => {
  const { logBranchResolution } = require('../src/utils/branchResolver');
  assert.doesNotThrow(() =>
    logBranchResolution('v1', { source: 'tip-match', branch: 'master', candidates: ['master', 'rel'] })
  );
  assert.doesNotThrow(() =>
    logBranchResolution('v1', { source: 'default-branch', branch: 'master', candidates: ['master'] })
  );
  assert.doesNotThrow(() =>
    logBranchResolution('v1', { source: 'lexicographic', branch: 'dev', candidates: ['dev'] })
  );
  assert.doesNotThrow(() =>
    logBranchResolution('v1', { source: 'tip-match', branch: 'master', candidates: [], degraded: true })
  );
  assert.doesNotThrow(() =>
    logBranchResolution('v1', { source: 'fallback-default', branch: 'master', reason: '无包含分支' })
  );
  assert.doesNotThrow(() => logBranchResolution('v1', { source: 'unresolvable', branch: null, reason: 'x' }));
});

test('parseContainingRefs：已知远程名不匹配/重复 key/跨远程同名分支均正确处理', () => {
  const { parseContainingRefs } = require('../src/utils/branchResolver');
  assert.deepEqual(parseContainingRefs('refs/remotes/other/x c1', 'origin', ['origin']), []);
  const dup = parseContainingRefs('refs/remotes/origin/master c1\nrefs/remotes/origin/master c1', 'origin', ['origin']);
  assert.deepEqual(dup, [{ name: 'master', sha: 'c1' }]);
  const cross = parseContainingRefs(
    'refs/remotes/origin/master c1\nrefs/remotes/upstream/master c2',
    'zzz',
    ['origin', 'upstream']
  );
  assert.deepEqual(cross, [{ name: 'master', sha: 'c1' }]);
});

test('selectRemote：upstream 远程不在已知列表时回落 origin', () => {
  const { selectRemote } = require('../src/utils/branchResolver');
  const run = makeRunner({ 'rev-parse --abbrev-ref --symbolic-full-name @{upstream}': 'weird/main' });
  assert.equal(selectRemote('/repo', run, ['origin']), 'origin');
});

test('execGit：输出超限（ENOBUFS）抛出明确错误', () => {
  const Module = require('module');
  const target = require.resolve('../src/utils/branchResolver');
  const original = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === 'child_process') {
      return {
        execFileSync() {
          const err = new Error('spawnSync ENOBUFS');
          err.code = 'ENOBUFS';
          throw err;
        }
      };
    }
    return original.call(this, request, parent, isMain);
  };
  delete require.cache[target];
  let mod;
  try {
    mod = require(target);
  } finally {
    Module._load = original;
    delete require.cache[target];
  }
  assert.throws(() => mod.execGit(['--version'], {}), /字节上限/);
});
