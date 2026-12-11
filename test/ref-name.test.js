'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { runGit, isSafeRef, isLocalBranchName } = require('../src/utils/refName');

test('isSafeRef：合法分支名通过', () => {
  for (const ref of ['master', 'main', 'release/2026.11', 'feature_x', 'v1.0.3-fix']) {
    assert.equal(isSafeRef(ref), true, ref);
  }
});

test('isSafeRef：空值 / 前导 - / 超长段 判为非法', () => {
  assert.equal(isSafeRef(''), false);
  assert.equal(isSafeRef('   '), false);
  assert.equal(isSafeRef('-x'), false);
  assert.equal(isSafeRef('a'.repeat(256)), false);
});

test('isSafeRef：控制字符 / 零宽字符 / 填充字符 判为非法', () => {
  assert.equal(isSafeRef('ma\u0000ster'), false);
  assert.equal(isSafeRef('ma\u200bster'), false);
  assert.equal(isSafeRef('ma\u3164ster'), false);
});

test('isSafeRef：git 特殊字符判为非法', () => {
  for (const ref of ['a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b']) {
    assert.equal(isSafeRef(ref), false, ref);
  }
});

test('isSafeRef：结尾 / 结尾点 / 连续点 / 连续斜杠 判为非法', () => {
  assert.equal(isSafeRef('release/'), false);
  assert.equal(isSafeRef('release.'), false);
  assert.equal(isSafeRef('release..1'), false);
  assert.equal(isSafeRef('release//2026'), false);
});

test('isLocalBranchName：无 gitRoot 直接返回 false', () => {
  assert.equal(isLocalBranchName('', 'master', () => 'x'), false);
});

test('isLocalBranchName：本地分支命中返回 true', () => {
  const run = (args) => {
    if (args.join(' ') === 'rev-parse --verify --quiet refs/heads/master') {
      return 'abc123';
    }
    throw new Error('unexpected git');
  };
  assert.equal(isLocalBranchName('/repo', 'master', run), true);
});

test('isLocalBranchName：远程分支命中返回 true', () => {
  const seen = [];
  const run = (args) => {
    const key = args.join(' ');
    seen.push(key);
    if (key === 'rev-parse --verify --quiet refs/heads/release') {
      throw new Error('no local');
    }
    if (key === 'remote') {
      return 'origin\nupstream\n';
    }
    if (key === 'rev-parse --verify --quiet refs/remotes/origin/release') {
      return 'abc';
    }
    throw new Error('unexpected: ' + key);
  };
  assert.equal(isLocalBranchName('/repo', 'release', run), true);
  assert.ok(seen.includes('rev-parse --verify --quiet refs/remotes/origin/release'));
});

test('isLocalBranchName：remote 列表失败 / 均未命中返回 false', () => {
  const run = (args) => {
    if (args.join(' ') === 'remote') {
      throw new Error('git broken');
    }
    throw new Error('no ref');
  };
  assert.equal(isLocalBranchName('/repo', 'release', run), false);
});

test('isLocalBranchName：本地未见但远程列表为空返回 false', () => {
  const run = (args) => {
    const key = args.join(' ');
    if (key === 'remote') {
      return '';
    }
    throw new Error('no ref');
  };
  assert.equal(isLocalBranchName('/repo', 'release', run), false);
});

test('runGit：可执行本地 git 命令并 trim 输出', () => {
  const out = runGit(['--version']);
  assert.match(out, /^git version/);
});
