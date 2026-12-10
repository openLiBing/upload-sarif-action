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
  extractHostFromGitUrl,
  isFullGitUrl,
  isValidRepoShortName,
  isRepoUrlOf,
  repoIdentityOf,
  resolveGitUrl,
  resolveObsRepoName,
  sameRepoIdentity,
  sanitizeRepoName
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

/**
 * 日志出口：仓库地址进入日志前**先脱敏、再清洗**（顺序不可颠倒）。
 * `scrub` 只去控制字符，挡不住 `https://oauth2:TOKEN@host/o/r.git` 这类内嵌凭证；
 * 日志一旦落到流水线即公开可见，故所有回显仓库地址/远端地址的日志点统一走本函数。
 */
function describeRepoRef(value) {
  return scrub(extractCleanGitUrl(value));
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
 * @returns {{scanRoot:string, gitRoot:string, multiRepo:boolean, gitRootRelation:string,
 *   repoUrl:string, branch:string, commitId:string, commitSource:string,
 *   obsRepoName:string, obsOwner:string}}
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
      `repository 仅支持完整 git URL 或 owner/name 短写，实际输入: ${describeRepoRef(repositoryInput)}`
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
  // 扫描根身份关系（替代单一布尔 gitRootIsTarget）：
  //   target   扫描根就是本次上报的目标仓工作副本 → HEAD / 本地分支可信
  //   platform 扫描根是流水线所在仓（单仓形态）→ 仅显式 ref 才做本地解析，缺省保持平台值
  //   other    有 .git 但不是目标仓（产物模式下 CI 仓自身被 checkout）→ HEAD/分支不可用
  //   none     扫描根没有 .git
  // 身份比较一律用 host + owner/repo：isRepoUrlOf 只比路径，跨主机同名仓会被误判成同一仓。
  const platformHost =
    extractHostFromGitUrl(platform.repoUrl) || (isGitHub ? 'github.com' : 'gitcode.com');
  const scanRootIdentity = isFullGitUrl(remoteUrl) ? repoIdentityOf(remoteUrl) : null;
  const targetIdentity = repositoryInput
    ? repoIdentityOf(repositoryInput, (scanRootIdentity && scanRootIdentity.host) || platformHost)
    : null;
  let gitRootRelation = 'none';
  if (gitRoot) {
    if (targetIdentity) {
      // 显式声明了目标仓：只有主机 + 完整路径都对得上，才认为工作副本就是目标仓
      gitRootRelation = sameRepoIdentity(scanRootIdentity, targetIdentity) ? 'target' : 'other';
    } else if (multiRepo) {
      // 未显式声明且 remote ≠ 平台仓：扫描根即目标仓（repoUrl 同样从它推断）
      gitRootRelation = 'target';
    } else {
      gitRootRelation = 'platform';
    }
  }
  if (!gitRoot && (repositoryInput || refInput)) {
    console.log('[WARN] 多仓模式未找到扫描根 .git，commitId 将回落 ref/平台触发 sha，可能不代表目标仓');
  }
  if (gitRoot && gitRootRelation === 'other') {
    console.log(
      `[WARN] 扫描根 git 不是目标仓工作副本（remote=${describeRepoRef(remoteUrl) || '(空)'}），` +
        '不使用扫描根 HEAD/本地分支做归因'
    );
  }
  // 产物模式（目标仓未 checkout）且未声明 ref：branch/commitId 只能取自流水线上下文，
  // 回调里 repoUrl=目标仓、branch/commitId=流水线仓，三者不同源，必须显式告警而不是静默回落。
  if (repositoryInput && !refInput && gitRootRelation !== 'target') {
    console.log(
      `[WARN] 未传 ref：branch/commitId 取自流水线仓上下文（branch=${scrub(platform.branch) || '(空)'}，` +
        'commitId 来源=platform），可能不属于目标仓 ' +
        `${describeRepoRef(repositoryInput)}；产物模式建议显式传 ref（分支或 40 位 sha）`
    );
  }

  // ---- branch ----
  // 只有 target / platform 两种关系下本地 git 才可信：target 走 HEAD 推断，
  // platform（单仓）只在**显式 ref** 时解析——ref 缺省仍透传平台值，保证三输入缺省零回归。
  let branch = String(platform.branch || '');
  let refResolvedCommit = '';
  if (refInput) {
    if (!isSafeRef(refInput)) {
      console.log(`[WARN] ref=${scrub(refInput)} 不是合法的 git 引用（含非法字符），已忽略解析，回落平台分支`);
    } else if (gitRootRelation === 'target' || gitRootRelation === 'platform') {
      const res = resolveBranchForRef(gitRoot, refInput, run, netRun);
      logBranchResolution(refInput, res);
      refResolvedCommit = String(res.commit || '');
      if (res.branch) {
        branch = res.branch;
      } else if (gitRootRelation === 'target') {
        // 扫描根就是目标仓：解析不到所属分支时按用户声明的 ref 上报，不借流水线仓（另一仓）的分支冒充。
        // 与 ref 缺省路径 inferBranchFromGit 的「保留 tag」兜底同口径，避免跨仓串味。
        branch = refInput;
        console.log(
          `[WARN] ref=${scrub(refInput)} 未能解析到所属分支，按声明值上报` +
            '（扫描根即目标仓，不回落流水线仓分支）'
        );
      } else {
        // 单仓（扫描根即平台仓）：平台分支与扫描根同仓，回落语义成立。
        branch = String(platform.branch || '');
        console.log(
          `[WARN] ref=${scrub(refInput)} 未能解析到所属分支，已回落平台分支 ${scrub(platform.branch)}（与扫描根同仓）`
        );
      }
    } else {
      // 无目标仓工作副本（产物模式）：按用户声明值上报，不拿 CI 仓的分支解析结果冒充
      branch = refInput;
      console.log(`[branch] ref=${scrub(refInput)} 按声明值上报（扫描根非目标仓工作副本，跳过本地解析）`);
    }
  } else if (gitRootRelation === 'target') {
    branch = inferBranchFromGit(gitRoot, run, netRun, platform);
  }

  // ---- commitId ----
  // 顺序：目标仓 HEAD（仅 target 关系）→ ref 的 40 位 sha → 平台触发 sha。
  // 显式 sha 在单仓（platform）与产物模式（other）下同样优先于平台事件 sha。
  let commitId = String(platform.commitId || '');
  let commitSource = 'platform';
  if (gitRootRelation === 'target') {
    let head = '';
    try {
      head = String(run(['rev-parse', 'HEAD'], gitRoot)).trim();
    } catch (e) {
      head = '';
    }
    if (head) {
      commitId = head;
      commitSource = 'scan-root';
      // 显式 ref 解析出的提交与扫描根 HEAD 不同：branch 指向的提交不是被扫描的代码，
      // 回流平台会形成「分支 ≠ 提交」的错配，必须显式告警（commitId 仍以扫描根 HEAD 为准）。
      if (refResolvedCommit && refResolvedCommit !== head) {
        console.log(
          `[WARN] ref=${scrub(refInput)} 解析出的提交 ${scrub(refResolvedCommit)} 与扫描根 HEAD ${scrub(head)} 不一致，` +
            'commitId 仍以扫描根 HEAD 为准，请确认扫描代码与上报分支是否同一份'
        );
      }
    } else if (isFullSha(refInput)) {
      commitId = refInput.toLowerCase();
      commitSource = 'ref';
    }
  } else if (isFullSha(refInput)) {
    commitId = refInput.toLowerCase();
    commitSource = 'ref';
  }
  // 产物模式（目标仓未 checkout）显式传了非 40 位 SHA 的 ref（分支 / tag / 非法值被忽略后）：
  // branch 按声明值上报，但 commitId 只能取平台 sha，三者不同源。
  // README 承诺「只填分支时日志会给出告警」，此前仅 ref 缺省才告警，这里补齐（文案只陈述实际行为，
  // 不断言 ref 一定是分支——tag 与非法值同样会走到这里）。
  if (
    repositoryInput &&
    refInput &&
    !isFullSha(refInput) &&
    commitSource === 'platform' &&
    (gitRootRelation === 'other' || gitRootRelation === 'none')
  ) {
    console.log(
      `[WARN] ref=${scrub(refInput)} 不是 40 位提交 SHA（分支 / tag / 非法值），产物模式无目标仓工作副本，` +
        `commitId 回落平台 sha ${scrub(commitId) || '(空)'}，可能不属于目标仓 ${describeRepoRef(repositoryInput)}；` +
        '如需精确归因请填 40 位 sha'
    );
  }

  // ---- repoUrl / obsRepoName / obsOwner ----
  // 显式 repository 优先；缺省时若判定为「目标仓模式」（扫描根 remote 可解析且 ≠ 平台仓），
  // 与 branch/commitId 同源取扫描根 remote，保证四段归因一致（与 cm/scoa 的 gitUrl 推断口径一致）。
  const inferredTargetUrl =
    gitRootRelation === 'target' && isFullGitUrl(remoteUrl) ? extractCleanGitUrl(remoteUrl) : '';
  const repoUrl = repositoryInput
    ? resolveGitUrl(repositoryInput, remoteUrl || platform.repoUrl, isGitHub)
    : inferredTargetUrl || extractCleanGitUrl(platform.repoUrl);
  const obsRepoName = repositoryInput
    ? resolveObsRepoName(repositoryInput, platform.repoName)
    : inferredTargetUrl
      ? resolveObsRepoName(inferredTargetUrl, platform.repoName)
      : String(platform.repoName || 'unknown-repo');
  // 目标仓 owner：多仓模式下用于 OBS 对象键的额外区分段。同名仓（不同 owner）在同一次矩阵运行
  // 会算出相同的 runId / 时间片 / 文件名，不加区分段就会互相覆盖（PR #39 检视意见）。
  // 后端只校验对象键第 2 段等于上报仓名，owner 只能作为新增段，不能挤进仓名段。
  const ownerIdentity = targetIdentity || (multiRepo ? scanRootIdentity : null);
  const obsOwner = ownerIdentity
    ? sanitizeRepoName(ownerIdentity.ownerRepo.split('/')[0] || '')
    : '';

  console.log(
    `[repo] repository=${describeRepoRef(repositoryInput) || '(推断)'} ref=${scrub(refInput) || '(推断)'} ` +
      `path=${scrub(normalizePathInput(inputs.path)) || './'} 模式=${multiRepo ? '多仓' : '单仓'}` +
      `（扫描根身份：${gitRootRelation}）`
  );
  if (repositoryInput && obsRepoName !== String(platform.repoName || '')) {
    console.log(`[obs] OBS 仓名按 repository 归因: ${scrub(obsRepoName)}（平台仓名 ${scrub(platform.repoName)}）`);
  }
  console.log(`[commit] commitId=${scrub(commitId) || '(空)'}（来源：${commitSource}）`);

  return {
    scanRoot,
    gitRoot,
    multiRepo,
    gitRootRelation,
    repoUrl,
    branch,
    commitId,
    commitSource,
    obsRepoName,
    obsOwner
  };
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
  describeRepoRef,
  isFullSha
};
