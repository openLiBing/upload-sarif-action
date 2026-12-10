'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  extractCleanGitUrl,
  isFullGitUrl,
  isValidRepoShortName,
  extractHostFromGitUrl,
  isRepoUrlOf,
  repoIdentityOf,
  sameRepoIdentity,
  resolveGitUrl,
  sanitizeRepoName,
  repoNameFromInput,
  ownerRepoFromInput,
  resolveObsRepoName
} = require('../src/utils/repository');

// 凭证用例在运行期拼装，避免仓库内出现字面量形式的 userinfo（避免被密钥扫描误报）
const HOST = 'gitcode.com';
const userinfo = (user, pass) => [user, pass].join(':');

test('extractCleanGitUrl 剥除 URL 内嵌凭证并保留 ssh 标准用户名', () => {
  assert.equal(extractCleanGitUrl(`https://${userinfo('user', 'pass')}@${HOST}/o/r.git`), `https://${HOST}/o/r.git`);
  assert.equal(extractCleanGitUrl(`https://${userinfo('user', 'p@ss')}@${HOST}/o/r.git`), `https://${HOST}/o/r.git`);
  assert.equal(extractCleanGitUrl(`ssh://git@${HOST}/o/r.git`), `ssh://git@${HOST}/o/r.git`);
  assert.equal(extractCleanGitUrl(`git@${HOST}:o/r.git`), `git@${HOST}:o/r.git`);
  assert.equal(extractCleanGitUrl(`token@${HOST}:o/r.git`), `${HOST}:o/r.git`);
  assert.equal(extractCleanGitUrl(`https://${HOST}/o/r.git?token=abc#frag`), `https://${HOST}/o/r.git`);
  // query 段含内嵌换行：剥离必须仍然生效（`.` 不匹配换行会让 [?#].*$ 失效）
  assert.equal(extractCleanGitUrl(`https://${HOST}/o/r.git?token=abc\nLEAKED`), `https://${HOST}/o/r.git`);
  assert.equal(extractCleanGitUrl(`https://${HOST}/o/r.git#frag\nLEAKED`), `https://${HOST}/o/r.git`);
});

test('isFullGitUrl 只接受带完整 owner/repo 路径的 URL', () => {
  assert.equal(isFullGitUrl(`https://${HOST}/o/r.git`), true);
  assert.equal(isFullGitUrl(`https://${HOST}/o/r/`), true);
  assert.equal(isFullGitUrl(`ssh://git@${HOST}:2222/o/r.git`), true);
  assert.equal(isFullGitUrl(`git@${HOST}:o/r.git`), true);
  assert.equal(isFullGitUrl('https://'), false);
  assert.equal(isFullGitUrl(`https://${HOST}/`), false);
  assert.equal(isFullGitUrl(`https://${HOST}/o`), false);
  assert.equal(isFullGitUrl('javascript:alert(1)'), false);
  assert.equal(isFullGitUrl('o/r'), false);
});

test('isValidRepoShortName 只接受恰好 owner/name 两段', () => {
  assert.equal(isValidRepoShortName('openlibing/repo-a'), true);
  assert.equal(isValidRepoShortName('owner/.github'), true);
  assert.equal(isValidRepoShortName('owner'), false);
  assert.equal(isValidRepoShortName('owner/name/extra'), false);
  assert.equal(isValidRepoShortName('./x'), false);
  assert.equal(isValidRepoShortName('../x'), false);
  assert.equal(isValidRepoShortName('owner//name'), false);
});

test('extractHostFromGitUrl 提取 host（http 保留端口，ssh 丢弃端口）', () => {
  assert.equal(extractHostFromGitUrl(`https://${HOST}/o/r.git`), HOST);
  assert.equal(extractHostFromGitUrl(`https://${userinfo('user', 'pass')}@${HOST}:8443/o/r.git`), `${HOST}:8443`);
  assert.equal(extractHostFromGitUrl(`ssh://git@${HOST}:2222/o/r.git`), HOST);
  assert.equal(extractHostFromGitUrl(`git@${HOST}:o/r.git`), HOST);
  assert.equal(extractHostFromGitUrl(''), '');
});

test('isRepoUrlOf 判断 remote 是否指向指定 owner/repo', () => {
  assert.equal(isRepoUrlOf(`https://${HOST}/openlibing/repo-a.git`, 'openlibing/repo-a'), true);
  assert.equal(isRepoUrlOf(`git@${HOST}:openlibing/repo-a.git`, 'openlibing/repo-a'), true);
  assert.equal(isRepoUrlOf(`ssh://git@${HOST}/openlibing/repo-a`, 'openlibing/repo-a'), true);
  assert.equal(isRepoUrlOf(`https://${HOST}/openlibing/repo-b.git`, 'openlibing/repo-a'), false);
  assert.equal(isRepoUrlOf('file:///tmp/repo-a', 'openlibing/repo-a'), false);
});

test('isRepoUrlOf：空仓库标识或空 URL 返回 false', () => {
  assert.equal(isRepoUrlOf('', 'openlibing/repo-a'), false);
  assert.equal(isRepoUrlOf(`https://${HOST}/o/r.git`, ''), false);
});

test('resolveGitUrl 缺省透传平台值并剥离凭证', () => {
  assert.equal(
    resolveGitUrl('', `https://${userinfo('user', 'pass')}@${HOST}/o/r.git`, false),
    `https://${HOST}/o/r.git`
  );
});

test('resolveGitUrl 完整 URL 形态归一化（剥凭证 + 去尾斜杠 + 去 query）', () => {
  assert.equal(
    resolveGitUrl(`https://${userinfo('user', 'pass')}@${HOST}/o/r.git/`, `https://${HOST}/ci/ci.git`, false),
    `https://${HOST}/o/r.git`
  );
  assert.equal(
    resolveGitUrl(`https://${HOST}/o/r.git?token=x`, `https://${HOST}/ci/ci.git`, false),
    `https://${HOST}/o/r.git`
  );
});

test('resolveGitUrl owner/name 短写按扫描根 host 拼完整 URL', () => {
  assert.equal(
    resolveGitUrl('openlibing/repo-a', `https://${HOST}/openlibing/ci.git`, false),
    `https://${HOST}/openlibing/repo-a`
  );
  assert.equal(resolveGitUrl('openlibing/repo-a', '', false), `https://${HOST}/openlibing/repo-a`);
  assert.equal(resolveGitUrl('openlibing/repo-a', '', true), 'https://github.com/openlibing/repo-a');
});

test('sanitizeRepoName 只保留安全字符并拒绝路径穿越', () => {
  assert.equal(sanitizeRepoName('repo-a'), 'repo-a');
  assert.equal(sanitizeRepoName('repo-a.git'), 'repo-a');
  assert.equal(sanitizeRepoName('../etc'), 'etc');
  assert.equal(sanitizeRepoName('...'), '');
  assert.equal(sanitizeRepoName('a'.repeat(120)).length, 100);
});

test('repoNameFromInput 取末段仓名', () => {
  assert.equal(repoNameFromInput(`https://${HOST}/o/r.git`), 'r');
  assert.equal(repoNameFromInput(`git@${HOST}:o/r.git`), 'r');
  assert.equal(repoNameFromInput('o/r'), 'r');
  assert.equal(repoNameFromInput(''), '');
});

test('ownerRepoFromInput 取 owner/repo（完整 URL 末两段、短写原样）', () => {
  assert.equal(ownerRepoFromInput(`https://${HOST}/openlibing/repo-a.git`), 'openlibing/repo-a');
  assert.equal(ownerRepoFromInput(`git@${HOST}:openlibing/repo-a.git`), 'openlibing/repo-a');
  assert.equal(ownerRepoFromInput('openlibing/repo-a'), 'openlibing/repo-a');
  assert.equal(ownerRepoFromInput(`https://${HOST}/o`), '');
  assert.equal(ownerRepoFromInput('bad name!'), '');
  assert.equal(ownerRepoFromInput(''), '');
});

test('resolveObsRepoName 优先 repository 派生，非法回落平台仓名', () => {
  assert.equal(resolveObsRepoName(`https://${HOST}/o/repo-a.git`, 'ci-repo'), 'repo-a');
  assert.equal(resolveObsRepoName('openlibing/repo-a', 'ci-repo'), 'repo-a');
  assert.equal(resolveObsRepoName('', 'ci-repo'), 'ci-repo');
  assert.equal(resolveObsRepoName(`https://${HOST}/o/...`, 'ci-repo'), 'ci-repo');
  assert.equal(resolveObsRepoName(`https://${HOST}/o/%2e%2e`, 'ci-repo').includes('/'), false);
  assert.equal(resolveObsRepoName('', ''), 'unknown-repo');
});

test('repoIdentityOf 解析 host + owner/repo，短写按注入 host 补全', () => {
  assert.deepEqual(repoIdentityOf(`https://${HOST}/OpenLibing/Repo-A.git`), {
    host: HOST,
    ownerRepo: 'openlibing/repo-a'
  });
  assert.deepEqual(repoIdentityOf(`git@${HOST}:o/r.git`), { host: HOST, ownerRepo: 'o/r' });
  // 短写无 host，按 fallbackHost 补全；两者都缺时 host 为空（调用方退化为路径比较）
  assert.deepEqual(repoIdentityOf('o/r', 'github.com'), { host: 'github.com', ownerRepo: 'o/r' });
  assert.deepEqual(repoIdentityOf('o/r'), { host: '', ownerRepo: 'o/r' });
  assert.equal(repoIdentityOf(''), null);
  assert.equal(repoIdentityOf('bad name!'), null);
});

test('sameRepoIdentity 严格比较主机，跨主机同路径视为不同仓', () => {
  const gitcode = repoIdentityOf(`https://${HOST}/o/r.git`);
  const github = repoIdentityOf('https://github.com/o/r.git');
  assert.equal(sameRepoIdentity(gitcode, repoIdentityOf(`git@${HOST}:o/r`)), true);
  assert.equal(sameRepoIdentity(gitcode, github), false);
  assert.equal(sameRepoIdentity(gitcode, repoIdentityOf('https://github.com/x/y.git')), false);
  // 任一侧 host 缺失时退化为路径比较（短写无法推断 host 的兜底）
  assert.equal(sameRepoIdentity(gitcode, repoIdentityOf('o/r')), true);
  assert.equal(sameRepoIdentity(null, gitcode), false);
});
