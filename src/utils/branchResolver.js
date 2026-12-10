'use strict';

/**
 * ref（分支 / tag / commitId）归因到所属分支（与 code-metrics-action 的 branchResolver 同口径，瘦身版）。
 *
 * 平台按分支注册扫描记录：ref 为 tag 或 commitId 时，直接把该值当作分支上报会导致
 * 「当前分支未录入平台」。本模块用本地 git 对象找出包含该提交的分支，按
 * 「分支顶端命中 → 默认分支 → 字典序」选出唯一分支；解析失败由调用方决定回落策略。
 *
 * 所有 git 调用走 execFileSync 参数数组（不经 shell），`ref` 先过 isSafeRef 白名单，
 * 非法值不会进入 argv；网络类命令带 60s 超时并禁用交互式提示。
 */

const { execFileSync } = require('child_process');

/** 网络类 git 命令超时（ms） */
const NETWORK_TIMEOUT_MS = 60000;
/** git 输出上限（字节）：超大仓引用列表截断会导致候选不全，超限直接抛错走降级 */
const MAX_GIT_BUFFER = 32 * 1024 * 1024;
/** 日志中最多展示的候选分支数 */
const MAX_LOGGED_CANDIDATES = 10;
/** ref 单段长度上限（字节） */
const MAX_REF_SEGMENT_LEN = 255;
/** 远程名长度上限 */
const MAX_REMOTE_NAME_LEN = 128;

/** 控制字符、所有 Unicode 空白分隔符、格式字符（零宽/双向覆写等） */
const UNSAFE_REF_CHARS_RE = /[\p{Cc}\p{Z}\p{Cf}]/u;
const VARIATION_SELECTOR_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
const FILLER_CHARS_RE = /[\u115f\u1160\u3164\uffa0]/u;
/** 远程名白名单：远程名进 argv，拒绝以 `-` 开头的参数注入形态 */
const SAFE_REMOTE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

/** 日志清洗：去掉换行与控制字符，防日志行伪造 */
function scrub(value) {
  return String(value == null ? '' : value)
    .replace(/[\p{Cc}]+/gu, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** 执行 git（参数数组，不经 shell）；返回 trim 后的 stdout */
function execGit(args, options = {}) {
  try {
    return String(
      execFileSync('git', args, {
        encoding: 'utf8',
        maxBuffer: MAX_GIT_BUFFER,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: options.cwd,
        timeout: options.timeout || 0,
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: '0',
          GCM_INTERACTIVE: 'never'
        }
      }) || ''
    ).trim();
  } catch (e) {
    if (e && e.code === 'ENOBUFS') {
      throw new Error(`git 输出超过 ${MAX_GIT_BUFFER} 字节上限`);
    }
    throw e;
  }
}

/** 本地只读 git */
function runGit(args, cwd) {
  return execGit(args, { cwd });
}

/** 网络类 git（ls-remote / fetch），带超时与禁交互 */
function runGitNetwork(args, cwd) {
  return execGit(args, { cwd, timeout: NETWORK_TIMEOUT_MS });
}

/**
 * ref 安全白名单（git check-ref-format 口径的可见字符子集）：
 * 拒绝前导 `-`、`~ ^ : ? * [ \`、`..`、`@{`、单 `@`、首尾 `/`、`//`、
 * `.` 开头/结尾的路径段、`.lock` 结尾、单段超 255 字节，以及控制/格式/变体选择符/填充字符。
 * 放行 git 合法特殊字符与 CJK 等可见字符（参数数组不经 shell，无注入语义，只拒绝会搞乱日志的字符）。
 */
function isSafeRef(ref) {
  const value = String(ref || '').trim();
  if (
    !value ||
    value.startsWith('-') ||
    value.split('/').some((seg) => Buffer.byteLength(seg, 'utf8') > MAX_REF_SEGMENT_LEN)
  ) {
    return false;
  }
  if (UNSAFE_REF_CHARS_RE.test(value) || VARIATION_SELECTOR_RE.test(value) || FILLER_CHARS_RE.test(value)) {
    return false;
  }
  if (/[~^:?*[\\]/.test(value)) {
    return false;
  }
  if (value === '@' || value.indexOf('..') >= 0 || value.indexOf('@{') >= 0) {
    return false;
  }
  if (value.startsWith('/') || value.endsWith('/') || value.indexOf('//') >= 0) {
    return false;
  }
  if (value.endsWith('.') || value.endsWith('.lock')) {
    return false;
  }
  return value.split('/').every((part) => Boolean(part) && !part.startsWith('.') && !part.endsWith('.lock'));
}

/** 远程名白名单（远程名会进入 fetch/ls-remote 的 argv） */
function isSafeRemoteName(name) {
  const value = String(name || '').trim();
  return Boolean(value) && value.length <= MAX_REMOTE_NAME_LEN && SAFE_REMOTE_NAME_RE.test(value);
}

/**
 * 解析 `git for-each-ref --contains <commit> --format='%(refname) %(objectname)'` 输出：
 * - 支持 refs/remotes/<remote>/<name> 与 refs/heads/<name>；HEAD 符号引用不作候选；
 * - 已知远程名时按最长前缀剥远程名（兼容远程名自身含 `/`）；
 * - 优先只取指定远程的分支，该远程无分支时退化为任意远程，最后退化为本地分支；按分支名去重。
 */
function parseContainingRefs(stdout, remote = 'origin', remotes = []) {
  const primary = [];
  const others = [];
  const local = [];
  const seen = new Set();
  const knownRemotes = (remotes || [])
    .map((item) => String(item || '').trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);

  const splitRemote = (refname) => {
    const rest = refname.slice('refs/remotes/'.length);
    if (knownRemotes.length > 0) {
      for (const candidate of knownRemotes) {
        if (rest.startsWith(`${candidate}/`)) {
          return { remote: candidate, name: rest.slice(candidate.length + 1) };
        }
      }
      return null;
    }
    const matched = /^([^/]+)\/(.+)$/.exec(rest);
    return matched ? { remote: matched[1], name: matched[2] } : null;
  };

  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const sep = line.lastIndexOf(' ');
    if (sep <= 0) {
      continue;
    }
    const refname = line.slice(0, sep).trim();
    const sha = line.slice(sep + 1).trim();
    if (refname.startsWith('refs/heads/')) {
      const name = refname.slice('refs/heads/'.length);
      if (name && name !== 'HEAD' && !seen.has(`local/${name}`)) {
        seen.add(`local/${name}`);
        local.push({ name, sha });
      }
      continue;
    }
    if (!refname.startsWith('refs/remotes/')) {
      continue;
    }
    const parsed = splitRemote(refname);
    if (!parsed || !parsed.name || parsed.name === 'HEAD') {
      continue;
    }
    const key = `${parsed.remote}/${parsed.name}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    (parsed.remote === remote ? primary : others).push({ name: parsed.name, sha });
  }
  const list = primary.length ? primary : others.length ? others : local;
  const deduped = [];
  const names = new Set();
  for (const item of list) {
    if (names.has(item.name)) {
      continue;
    }
    names.add(item.name);
    deduped.push(item);
  }
  return deduped;
}

/**
 * 三级选取（纯函数）：
 * 1. 有「分支顶端命中」→ 优先默认分支，其次字典序首个；
 * 2. 否则默认分支在候选集内 → 默认分支；
 * 3. 否则字典序首个。
 */
function pickBranch(candidates, tipBranches, defaultBranch) {
  const values = Array.from(
    new Set((candidates || []).map((item) => String(item || '').trim()).filter(Boolean))
  ).sort();
  if (values.length === 0) {
    return null;
  }
  const tips = new Set((tipBranches || []).map((item) => String(item || '').trim()).filter(Boolean));
  const def = String(defaultBranch || '').trim();
  if (tips.size > 0) {
    if (def && tips.has(def)) {
      return { branch: def, source: 'tip-match' };
    }
    return { branch: Array.from(tips).sort()[0], source: 'tip-match' };
  }
  if (def && values.indexOf(def) >= 0) {
    return { branch: def, source: 'default-branch' };
  }
  return { branch: values[0], source: 'lexicographic' };
}

/** 列出远程名（白名单过滤；执行失败返回空数组） */
function listRemotes(gitCwd, run) {
  try {
    return String(run(['remote'], gitCwd))
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter((item) => isSafeRemoteName(item));
  } catch (e) {
    return [];
  }
}

/**
 * 选默认远程，不写死 origin：当前分支 upstream 远程 → origin → 唯一远程 → 第一个远程。
 */
function selectRemote(gitCwd, run, remotes) {
  if (!remotes || remotes.length === 0) {
    return 'origin';
  }
  try {
    const upstream = String(run(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], gitCwd));
    if (upstream) {
      // 远程名自身可能含 `/`：按最长已知远程名匹配前缀
      const candidates = remotes.slice().sort((a, b) => b.length - a.length);
      for (const candidate of candidates) {
        if (upstream.startsWith(`${candidate}/`)) {
          return candidate;
        }
      }
    }
  } catch (e) {
    // 无 upstream 配置：继续按 origin/唯一/首个回落
  }
  if (remotes.indexOf('origin') >= 0) {
    return 'origin';
  }
  return remotes[0];
}

/**
 * 默认分支四级探测（惰性调用方保证只在需要时执行）：
 * `<remote>/HEAD` → `ls-remote --symref` → 本地 main/master → `ls-remote --heads`。
 */
function resolveDefaultBranch(gitCwd, run, netRun, remote = 'origin') {
  const stripRemote = (value) => {
    const text = String(value || '').trim();
    return text.startsWith(`${remote}/`) ? text.slice(remote.length + 1) : text;
  };
  try {
    const sym = stripRemote(run(['symbolic-ref', '--short', `refs/remotes/${remote}/HEAD`], gitCwd));
    if (sym) {
      return sym;
    }
  } catch (e) {
    // 无远程 HEAD 符号引用：继续网络探测
  }
  if (isSafeRemoteName(remote)) {
    try {
      const out = String(netRun(['ls-remote', '--symref', remote, 'HEAD'], gitCwd));
      const matched = out.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m);
      if (matched) {
        return matched[1];
      }
    } catch (e) {
      // 远程不可达：继续本地兜底
    }
  }
  for (const name of ['main', 'master']) {
    try {
      run(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], gitCwd);
      return name;
    } catch (e) {
      // 本地无该分支
    }
  }
  if (isSafeRemoteName(remote)) {
    try {
      const out = String(netRun(['ls-remote', '--heads', remote], gitCwd));
      const names = out
        .split(/\r?\n/)
        .map((line) => {
          const matched = line.match(/refs\/heads\/(\S+)$/);
          return matched ? matched[1] : '';
        })
        .filter(Boolean);
      if (names.indexOf('main') >= 0) {
        return 'main';
      }
      if (names.indexOf('master') >= 0) {
        return 'master';
      }
      return names.sort()[0] || '';
    } catch (e) {
      return '';
    }
  }
  return '';
}

/** 是否浅克隆（`git rev-parse --is-shallow-repository`，老版本 git 失败按非浅克隆处理） */
function isShallowRepository(gitCwd, run) {
  try {
    return String(run(['rev-parse', '--is-shallow-repository'], gitCwd)).trim() === 'true';
  } catch (e) {
    return false;
  }
}

/**
 * 浅克隆补历史：`fetch --unshallow --no-tags --no-write-fetch-head <remote>`。
 * 只补一次，失败返回 {ok:false, error} 由调用方告警并降级。
 */
function deepenHistory(gitCwd, netRun, remote = 'origin') {
  try {
    netRun(['fetch', '--unshallow', '--no-tags', '--no-write-fetch-head', remote], gitCwd);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

/** 判定 ref 是否为分支形态（本地分支或远程跟踪分支），返回归一后的分支名 */
function matchBranchRef(gitCwd, ref, run, remotes, remote) {
  const value = String(ref || '').trim();
  if (!value) {
    return null;
  }
  const verify = (rev) => {
    try {
      return String(run(['rev-parse', '--verify', '--quiet', rev], gitCwd)).trim();
    } catch (e) {
      return '';
    }
  };
  // 1) 本地分支
  if (verify(`refs/heads/${value}`)) {
    return { branch: value, remote, viaRemote: false };
  }
  // 2) ref 自带远程前缀（如 origin/xxx）
  for (const candidate of remotes) {
    if (value.startsWith(`${candidate}/`)) {
      const bare = value.slice(candidate.length + 1);
      if (bare && verify(`refs/remotes/${candidate}/${bare}`)) {
        return { branch: bare, remote: candidate, viaRemote: true };
      }
    }
  }
  // 3) 任一远程下的同名分支（默认远程优先）
  const ordered = [remote].concat(remotes.filter((item) => item !== remote));
  for (const candidate of ordered) {
    if (candidate && verify(`refs/remotes/${candidate}/${value}`)) {
      return { branch: value, remote: candidate, viaRemote: true };
    }
  }
  return null;
}

/**
 * 把 ref（分支 / tag / commitId）解析为所属分支；本函数不抛错。
 * 返回 {branch, source, candidates, commit, degraded, reason}：
 * - 分支形态 → source='ref-branch'（调用方零变更路径）；
 * - 解析失败 → branch=null + reason，由调用方决定回落策略。
 */
function resolveBranchForRef(gitCwd, ref, run = runGit, netRun = runGitNetwork, defaultBranch) {
  const value = String(ref || '').trim();
  const fail = (reason) => ({ branch: null, source: 'unresolvable', candidates: [], reason });
  if (!value) {
    return fail('ref 为空');
  }
  if (!isSafeRef(value)) {
    return fail('ref 含非法字符，跳过解析');
  }
  const remotes = listRemotes(gitCwd, run);
  const remote = selectRemote(gitCwd, run, remotes);
  let cachedDefault;
  const getDefaultBranch = () => {
    if (cachedDefault === undefined) {
      cachedDefault =
        typeof defaultBranch === 'function'
          ? String(defaultBranch() || '')
          : defaultBranch !== undefined
            ? String(defaultBranch || '')
            : resolveDefaultBranch(gitCwd, run, netRun, remote);
    }
    return cachedDefault;
  };
  const matched = matchBranchRef(gitCwd, value, run, remotes, remote);
  if (matched) {
    let tip = '';
    try {
      tip = String(run(['rev-parse', '--verify', '--quiet', `${value}^{commit}`], gitCwd)).trim();
    } catch (e) {
      tip = '';
    }
    return { branch: matched.branch, source: 'ref-branch', candidates: [], commit: tip || undefined };
  }
  const failOrFallback = (reason, knownCommit) => {
    const fallback = getDefaultBranch();
    if (fallback) {
      return {
        branch: fallback,
        source: 'fallback-default',
        candidates: [],
        commit: knownCommit || undefined,
        reason
      };
    }
    return { ...fail(reason), commit: knownCommit || undefined };
  };
  let commit = '';
  try {
    commit = String(run(['rev-parse', '--verify', '--quiet', `${value}^{commit}`], gitCwd)).trim();
  } catch (e) {
    commit = '';
  }
  if (!commit) {
    return failOrFallback('ref 无法解析为提交');
  }
  const containingArgs = ['for-each-ref', '--contains', commit, '--format=%(refname) %(objectname)'];
  const queryRefs = () => {
    const remoteRefs = parseContainingRefs(String(run([...containingArgs, 'refs/remotes/'], gitCwd)), remote, remotes);
    if (remoteRefs.length > 0) {
      return remoteRefs;
    }
    return parseContainingRefs(String(run([...containingArgs, 'refs/heads/'], gitCwd)), remote, remotes);
  };
  let refs;
  try {
    refs = queryRefs();
  } catch (e) {
    return failOrFallback(`读取分支引用失败：${e && e.message ? e.message : '未知错误'}`, commit);
  }
  const tipsOf = (list) => list.filter((item) => item.sha === commit).map((item) => item.name);
  let degraded = false;
  if (isShallowRepository(gitCwd, run) && (refs.length === 0 || tipsOf(refs).length === 0)) {
    const deepened = deepenHistory(gitCwd, netRun, remote);
    if (!deepened.ok) {
      degraded = true;
      console.log(
        `[branch] 远程 ${scrub(remote)} 浅克隆补历史失败（fetch --unshallow）：` +
          `${scrub(deepened.error || '未知错误')}；候选分支可能不完整`
      );
    } else {
      try {
        refs = queryRefs();
      } catch (e) {
        degraded = true;
        console.log(
          `[branch] 补历史后重查包含分支失败：${scrub(e && e.message ? e.message : '未知错误')}；` +
            `沿用补前的 ${refs.length} 个候选`
        );
      }
    }
  }
  if (refs.length === 0) {
    const fallback = getDefaultBranch();
    if (fallback) {
      return {
        branch: fallback,
        source: 'fallback-default',
        candidates: [],
        commit,
        degraded: degraded || undefined,
        reason: '无包含该提交的分支引用（浅克隆补历史未取得或远端不可达）'
      };
    }
    return { ...fail('无包含该提交的分支引用且默认分支不可得'), commit, degraded: degraded || undefined };
  }
  const candidates = refs.map((item) => item.name);
  const tips = tipsOf(refs);
  const picked = pickBranch(candidates, tips, getDefaultBranch());
  return {
    branch: picked.branch,
    source: picked.source,
    candidates: candidates.slice().sort(),
    commit,
    degraded: degraded || undefined
  };
}

/** 输出解析结果日志（`[branch]` 前缀，E2E 取证锚点） */
function logBranchResolution(ref, res) {
  const value = scrub(ref);
  const branch = res.branch ? scrub(res.branch) : '';
  if (res.source === 'ref-branch') {
    console.log(`[branch] ref=${value} 为分支名，直接上报`);
    return;
  }
  if (branch && (res.source === 'tip-match' || res.source === 'default-branch' || res.source === 'lexicographic')) {
    const basis =
      res.source === 'tip-match'
        ? '分支顶端命中'
        : res.source === 'default-branch'
          ? '默认分支包含该提交'
          : '多个分支包含该提交，按字典序取首个';
    const shown = res.candidates.slice(0, MAX_LOGGED_CANDIDATES).map((item) => scrub(item));
    console.log(
      `[branch] ref=${value} 已解析为 ${branch}（依据：${basis}${shown.length ? `；候选：${shown.join(', ')}` : ''}）`
    );
    if (res.degraded) {
      console.log(`[branch] 注意：浅克隆补历史未成功，候选集可能不完整`);
    }
    return;
  }
  if (res.source === 'fallback-default' && branch) {
    console.log(`[branch] ref=${value} 未能解析到所属分支（原因：${scrub(res.reason || '未知')}），已回落默认分支 ${branch}`);
    return;
  }
  console.log(
    `[branch] ref=${value} 未能解析到所属分支且默认分支不可得（${scrub(res.reason || '未知')}），` +
      '回落策略由调用方按扫描根身份决定'
  );
}

module.exports = {
  isSafeRef,
  isSafeRemoteName,
  execGit,
  runGit,
  runGitNetwork,
  parseContainingRefs,
  pickBranch,
  listRemotes,
  selectRemote,
  resolveDefaultBranch,
  isShallowRepository,
  deepenHistory,
  matchBranchRef,
  resolveBranchForRef,
  logBranchResolution
};
