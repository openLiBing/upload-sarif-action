'use strict';

/**
 * 多仓归因编排：把「三个可选输入 + 扫描根 git 元数据 + 平台上下文」装配成最终上报归属。
 *
 * 设计原则（与 code-metrics-action / security-compilation-options-action 同口径）：
 * - **推断优先、输入仅覆盖**：三输入全缺省时与单仓既有行为逐字段一致；
 * - **多仓判定门控**：仅当 `repository` 显式提供，或扫描根 remote 可解析且 ≠ 平台仓时，
 *   才启用扫描根 git 推断（避免单仓 PR 事件 detached HEAD 被改成短 sha）；
 * - **失败 fail-open**：git 不可用 / 解析失败一律告警并回落平台值，不中断上传。
 *
 * 纯决策逻辑可注入 `run` / `netRun`（(args, cwd) => string），便于单测覆盖全部分支。
 */

const fs = require('fs');
const path = require('path');

const {
  extractCleanGitUrl,
  isFullGitUrl,
  isValidRepoShortName,
  isRepoUrlOf,
  resolveGitUrl,
  resolveObsRepoName,
  ownerRepoFromInput
} = require('./repository');
const { isSafeRef, resolveBranchForRef, logBranchResolution, runGit, runGitNetwork } = require('./branchResolver');

/** path 输入长度上限（防超长字符串进入 fs 调用与日志） */
const MAX_PATH_INPUT = 512;
/** 疑似 git root 的向下查找深度（与既有 resolveRepoRoot 的 -maxdepth 3 对齐） */
const MAX_GIT_SEARCH_DEPTH = 3;

/** 日志清洗：去控制字符与换行，防日志行伪造 */
function scrub(value) {
  return String(value == null ? '' : value)
    .replace(/[\p{Cc}]+/gu, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** `'./'` 与 `'.'` 视同未提供（GitCode runner 会把 action.yml default 注入 INPUT_*） */
function normalizePathInput(input) {
  const value = String(input || '').trim();
  if (!value || value === './' || value === '.') {
    return '';
  }
  return value;
}

/** 目录本身是否含 .git（目录或 worktree 的 gitdir 文件都算） */
function hasGitDir(dir) {
  try {
    return fs.existsSync(path.join(dir, '.git'));
  } catch (e) {
    return false;
  }
}

/**
 * 在起始目录下查找 git 根：命中 `start/.git` 直接返回；
 * 否则向下最多 MAX_GIT_SEARCH_DEPTH 层查找（跳过 node_modules 与 .git 内部），
 * 兼容「目标仓 checkout 到 workspace 子目录」的形态。找不到返回空串。
 */
function findGitRoot(startDir, maxDepth = MAX_GIT_SEARCH_DEPTH) {
  const root = path.resolve(startDir);
  if (hasGitDir(root)) {
    return root;
  }
  let level = [root];
  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const next = [];
    for (const dir of level) {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        entries = [];
      }
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name === '.git') {
          continue;
        }
        const child = path.join(dir, entry.name);
        if (hasGitDir(child)) {
          return child;
        }
        next.push(child);
      }
    }
    if (next.length === 0) {
      break;
    }
    level = next;
  }
  return '';
}

/** 路径是否位于工作区内（path.relative 判边界，避免 `/ws-evil` 被 `/ws` 前缀误放行） */
function isWithinWorkspace(resolvedPath, workspaceRoot) {
  const child = path.resolve(resolvedPath);
  const root = path.resolve(workspaceRoot);
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * 派生扫描根：path 归一化后非空则解析并校验（存在、是目录、realpath 后位于工作区内）；
 * 缺省为 workspace（现行为）。
 */
function resolveScanRoot(pathInput, workspace) {
  const normalized = normalizePathInput(pathInput);
  if (!normalized) {
    return workspace;
  }
  if (normalized.length > MAX_PATH_INPUT) {
    throw new Error(`path 过长（上限 ${MAX_PATH_INPUT} 字符）: ${scrub(normalized).slice(0, 64)}...`);
  }
  const resolved = path.resolve(workspace, normalized);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (e) {
    throw new Error(`path 目录不存在或不可访问: ${scrub(normalized)}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`path 不是目录: ${scrub(normalized)}`);
  }
  let realRoot;
  let realScan;
  try {
    realRoot = fs.realpathSync(workspace);
    realScan = fs.realpathSync(resolved);
  } catch (e) {
    throw new Error(`path 无法解析（权限不足或符号链接异常）: ${scrub(normalized)}`);
  }
  if (!isWithinWorkspace(realScan, realRoot)) {
    throw new Error(`path 必须位于工作区内（不允许 '../' 或绝对路径越界）: ${scrub(normalized)}`);
  }
  return resolved;
}

/** 读取扫描根 origin remote（失败返回空串） */
function readRemoteUrl(gitRoot, run) {
  if (!gitRoot) {
    return '';
  }
  try {
    return String(run(['remote', 'get-url', 'origin'], gitRoot)).trim();
  } catch (e) {
    return '';
  }
}

/** 40 位十六进制提交 */
function isFullSha(value) {
  return /^[0-9a-f]{40}$/i.test(String(value || '').trim());
}

/**
 * 装配归因结果。
 *
 * @param {object} params
 * @param {{repository?:string, ref?:string, path?:string}} params.inputs 三个可选输入
 * @param {string} params.workspace 工作区根（WORKSPACE / GITHUB_WORKSPACE / cwd）
 * @param {boolean} params.isGitHub 是否 GitHub Actions
 * @param {{repoUrl:string, branch:string, commitId:string, repoName:string, repo:string}} params.platform 平台上下文
 * @param {Function} [params.run] 本地 git 执行器 (args, cwd) => string
 * @param {Function} [params.netRun] 网络类 git 执行器 (args, cwd) => string
 * @returns {{scanRoot:string, gitRoot:string, multiRepo:boolean, repoUrl:string,
 *   branch:string, commitId:string, commitSource:string, obsRepoName:string}}
 */
function resolveAttribution(params) {
  const inputs = params.inputs || {};
  const workspace = params.workspace;
  const isGitHub = Boolean(params.isGitHub);
  const platform = params.platform || {};
  const run = params.run || runGit;
  const netRun = params.netRun || runGitNetwork;

  const repositoryInput = String(inputs.repository || '').trim();
  const refInput = String(inputs.ref || '').trim();

  // 入口形态校验：只接受完整 git URL 或 owner/name 短写，拼错即 fail-fast
  if (repositoryInput && !isFullGitUrl(repositoryInput) && !isValidRepoShortName(repositoryInput)) {
    throw new Error(
      `repository 仅支持完整 git URL 或 owner/name 短写，实际输入: ${scrub(extractCleanGitUrl(repositoryInput))}`
    );
  }

  const scanRoot = resolveScanRoot(inputs.path, workspace);
  const gitRoot = findGitRoot(scanRoot);
  const remoteUrl = readRemoteUrl(gitRoot, run);

  // 多仓判定门控：显式 repository，或扫描根 remote 可解析且 ≠ 流水线所在仓
  const platformRepo = String(platform.repo || '').trim();
  const multiRepo =
    Boolean(repositoryInput) ||
    Boolean(gitRoot && isFullGitUrl(remoteUrl) && platformRepo && !isRepoUrlOf(remoteUrl, platformRepo));
  // 扫描根是否就是「目标仓」的工作副本：决定 HEAD / 分支解析结果是否可信。
  // 产物模式下 CI 仓自身被 checkout（工作区有 .git）但目标仓没有副本，此时 HEAD 与本地分支都属于 CI 仓，
  // 不能用来做目标仓归因（2026-12-09 测试仓形态暴露的问题）。
  const targetOwnerRepo = repositoryInput ? ownerRepoFromInput(repositoryInput) : '';
  const gitRootIsTarget = Boolean(
    gitRoot && (targetOwnerRepo ? isRepoUrlOf(remoteUrl, targetOwnerRepo) : multiRepo)
  );
  if (!gitRoot && (repositoryInput || refInput)) {
    console.log('[WARN] 多仓模式未找到扫描根 .git，commitId 将回落 ref/平台触发 sha，可能不代表目标仓');
  }
  if (gitRoot && !gitRootIsTarget && (repositoryInput || multiRepo)) {
    console.log(
      `[WARN] 扫描根 git 不是目标仓工作副本（remote=${scrub(remoteUrl) || '(空)'}），` +
        '不使用扫描根 HEAD/本地分支做归因'
    );
  }

  // ---- branch ----
  let branch = String(platform.branch || '');
  if (refInput) {
    if (!isSafeRef(refInput)) {
      console.log(`[WARN] ref=${scrub(refInput)} 不是合法的 git 引用（含非法字符），已忽略解析，回落平台分支`);
    } else if (gitRootIsTarget) {
      const res = resolveBranchForRef(gitRoot, refInput, run, netRun);
      logBranchResolution(refInput, res);
      branch = res.branch || String(platform.branch || '');
      if (res.branch === null) {
        console.log(`[WARN] ref=${scrub(refInput)} 未能解析到所属分支，已回落平台分支 ${scrub(platform.branch)}`);
      }
    } else {
      // 无目标仓工作副本（产物模式）：按用户声明值上报，不拿 CI 仓的分支解析结果冒充
      branch = refInput;
      console.log(`[branch] ref=${scrub(refInput)} 按声明值上报（扫描根非目标仓工作副本，跳过本地解析）`);
    }
  } else if (multiRepo && gitRootIsTarget) {
    branch = inferBranchFromGit(gitRoot, run, netRun, platform);
  }

  // ---- commitId ----
  let commitId = String(platform.commitId || '');
  let commitSource = 'platform';
  if (multiRepo) {
    let head = '';
    if (gitRootIsTarget) {
      try {
        head = String(run(['rev-parse', 'HEAD'], gitRoot)).trim();
      } catch (e) {
        head = '';
      }
    }
    if (head) {
      commitId = head;
      commitSource = 'scan-root';
    } else if (isFullSha(refInput)) {
      commitId = refInput.toLowerCase();
      commitSource = 'ref';
    }
  }

  // ---- repoUrl / obsRepoName ----
  // 显式 repository 优先；缺省时若判定为「目标仓模式」（扫描根 remote 可解析且 ≠ 平台仓），
  // 与 branch/commitId 同源取扫描根 remote，保证四段归因一致（与 cm/scoa 的 gitUrl 推断口径一致）。
  const inferredTargetUrl =
    multiRepo && gitRootIsTarget && isFullGitUrl(remoteUrl) ? extractCleanGitUrl(remoteUrl) : '';
  const repoUrl = repositoryInput
    ? resolveGitUrl(repositoryInput, remoteUrl || platform.repoUrl, isGitHub)
    : inferredTargetUrl || extractCleanGitUrl(platform.repoUrl);
  const obsRepoName = repositoryInput
    ? resolveObsRepoName(repositoryInput, platform.repoName)
    : inferredTargetUrl
      ? resolveObsRepoName(inferredTargetUrl, platform.repoName)
      : String(platform.repoName || 'unknown-repo');

  console.log(
    `[repo] repository=${scrub(repositoryInput) || '(推断)'} ref=${scrub(refInput) || '(推断)'} ` +
      `path=${scrub(normalizePathInput(inputs.path)) || './'} 模式=${multiRepo ? '多仓' : '单仓'}`
  );
  if (repositoryInput && obsRepoName !== String(platform.repoName || '')) {
    console.log(`[obs] OBS 仓名按 repository 归因: ${scrub(obsRepoName)}（平台仓名 ${scrub(platform.repoName)}）`);
  }
  console.log(`[commit] commitId=${scrub(commitId) || '(空)'}（来源：${commitSource}）`);

  return { scanRoot, gitRoot, multiRepo, repoUrl, branch, commitId, commitSource, obsRepoName };
}

/**
 * 多仓模式缺省推断分支：分支名 → detached 精确 tag → 短 sha →（解析所属分支）→ 平台分支。
 * 推断出的 tag / 短 sha 同样解析为所属分支；任何失败都回落平台分支（不抛错）。
 */
function inferBranchFromGit(gitRoot, run, netRun, platform) {
  const fallback = String(platform.branch || '');
  let abbrev = '';
  try {
    abbrev = String(run(['rev-parse', '--abbrev-ref', 'HEAD'], gitRoot)).trim();
  } catch (e) {
    abbrev = '';
  }
  if (abbrev && abbrev !== 'HEAD') {
    console.log(`[branch] 扫描根当前分支: ${scrub(abbrev)}`);
    return abbrev;
  }
  let tag = '';
  if (abbrev === 'HEAD') {
    try {
      tag = String(run(['describe', '--tags', '--exact-match'], gitRoot)).trim();
    } catch (e) {
      tag = '';
    }
  }
  if (tag) {
    const res = resolveBranchForRef(gitRoot, tag, run, netRun);
    logBranchResolution(tag, res);
    return res.branch || tag || fallback;
  }
  let shortSha = '';
  try {
    shortSha = String(run(['rev-parse', '--short', 'HEAD'], gitRoot)).trim();
  } catch (e) {
    shortSha = '';
  }
  if (shortSha) {
    const res = resolveBranchForRef(gitRoot, shortSha, run, netRun);
    logBranchResolution(shortSha, res);
    if (res.branch) {
      return res.branch;
    }
  }
  console.log(`[branch] 扫描根为 detached HEAD 且无精确 tag，回落平台分支 ${scrub(fallback)}`);
  return fallback;
}

module.exports = {
  resolveAttribution,
  inferBranchFromGit,
  resolveScanRoot,
  findGitRoot,
  isWithinWorkspace,
  normalizePathInput,
  isFullSha
};
