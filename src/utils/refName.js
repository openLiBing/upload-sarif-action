'use strict';

/**
 * `ref` 合法性校验与「是否为本地可见分支名」判定（不发起任何网络 git 操作）。
 *
 * 口径对齐 code-metrics-action v1.0.7：`ref` 只接受分支名；tag / commitId / 未知 ref
 * 一律不推断所属分支（同一提交可能属于多个分支，选哪个都是猜，浅克隆下候选也不全），
 * 由调用方跳过本次上报并告警。
 *
 * 所有 git 调用走 execFileSync 参数数组（不经 shell），`ref` 先过 isSafeRef 白名单，
 * 非法值不会进入 argv。
 */

const { execFileSync } = require('child_process');

/** git 输出上限（字节） */
const MAX_GIT_BUFFER = 32 * 1024 * 1024;
/** ref 单段长度上限（字节） */
const MAX_REF_SEGMENT_LEN = 255;

/** 控制字符、所有 Unicode 空白分隔符、格式字符（零宽/双向覆写等） */
const UNSAFE_REF_CHARS_RE = /[\p{Cc}\p{Z}\p{Cf}]/u;
const VARIATION_SELECTOR_RE = /[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]/u;
const FILLER_CHARS_RE = /[\u115f\u1160\u3164\uffa0]/u;

/** 执行本地 git（参数数组，不经 shell）；返回 trim 后的 stdout，失败抛错由调用方处理 */
function runGit(args, cwd) {
  return String(
    execFileSync('git', args, {
      encoding: 'utf8',
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GCM_INTERACTIVE: 'never'
      }
    }) || ''
  ).trim();
}

/** `ref` 白名单：合法 git 引用名形态（非法值不进入 git argv） */
function isSafeRef(ref) {
  const value = String(ref || '').trim();
  if (
    !value ||
    value.startsWith('-') ||
    value.split('/').some((seg) => Buffer.byteLength(seg, 'utf8') > MAX_REF_SEGMENT_LEN)
  ) {
    return false;
  }
  if (
    UNSAFE_REF_CHARS_RE.test(value) ||
    VARIATION_SELECTOR_RE.test(value) ||
    FILLER_CHARS_RE.test(value)
  ) {
    return false;
  }
  if (/[~^:?*[\\]/.test(value)) {
    return false;
  }
  if (value.endsWith('/') || value.endsWith('.') || value.includes('..') || value.includes('//')) {
    return false;
  }
  return true;
}

/**
 * 判定 `ref` 是否为本地可见的分支名（`refs/heads/<ref>` 或任一 `refs/remotes/<remote>/<ref>`）。
 *
 * 只看本地引用，不做 `ls-remote`：拿不到就按「非分支」处理（跳过上报并告警），
 * 与 code-metrics-action v1.0.7 的「本地查不到即不上报」一致。
 *
 * @param {string} gitRoot 扫描根 git 工作副本路径
 * @param {string} ref ref 输入
 * @param {Function} run git 执行器 (args, cwd) => string
 * @returns {boolean} 是否为本地可见分支名
 */
function isLocalBranchName(gitRoot, ref, run = runGit) {
  if (!gitRoot) {
    return false;
  }
  const exists = (name) => {
    try {
      return String(run(['rev-parse', '--verify', '--quiet', name], gitRoot) || '').trim() !== '';
    } catch (e) {
      return false;
    }
  };
  if (exists(`refs/heads/${ref}`)) {
    return true;
  }
  let remotes = [];
  try {
    remotes = String(run(['remote'], gitRoot) || '')
      .split('\n')
      .map((item) => item.trim())
      .filter(Boolean);
  } catch (e) {
    remotes = [];
  }
  return remotes.some((remote) => exists(`refs/remotes/${remote}/${ref}`));
}

module.exports = {
  runGit,
  isSafeRef,
  isLocalBranchName
};
