'use strict';

/**
 * 多仓归因派生纯函数（与姊妹仓 security-compilation-options-action 的 utils/repository 同口径）。
 *
 * 唯一输入 `repository`（可选，命名与 checkout 参数一致）：
 * - 完整 .git URL（GitCode 形态）或 owner/name 短写（GitHub 形态）；
 * - 缺省时沿用平台上下文（单仓既有行为）。
 *
 * 独立成模块以便单元测试直接校验，并满足 Action 插件仓增量覆盖率门禁；
 * action 入口（index.js 的 run 主流程）由端到端流水线验证。
 */

/**
 * 剥除 git URL 中内嵌的 userinfo（如 http://user:pass@host/），并剥离 query/fragment。
 * - scheme 形态用 `[^/@]*@` 贪婪到路径前最后一个 @，覆盖密码本身含 @ 的情形；
 * - 无 scheme 的 scp 形态（token@host:owner/repo）同样脱敏，用于非法输入回显；
 * - query/fragment（?token=... / #token）不属于仓库标识，一并剥离。
 * 保留 ssh://git@、git@host:owner/repo 的标准用户名 git；无凭证 URL 清洗前后逐字节不变。
 */
function extractCleanGitUrl(url) {
  return String(url || '')
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?!git@)[^/]*@/, '$1')
    .replace(/^(?!git@)[^@/\s]+@([^@/\s:]+:)/, '$1')
    // query/fragment 可能含内嵌换行，`.` 不匹配换行会让剥离失效，这里用 [\s\S] 吃掉剩余全部内容
    .replace(/[?#][\s\S]*$/, '');
}

// git 传输协议白名单（scheme 大小写不敏感）：完整 URL 仅允许这些协议，
// 避免 javascript:/data: 等被下游渲染层误用的协议进入日志与上报 payload。
const GIT_SCHEME = 'https?|ssh|git\\+ssh|ssh\\+git|git\\+https|git';
const GIT_SCHEME_PREFIX = new RegExp(`^(?:${GIT_SCHEME}):\\/\\/`, 'i');
const FULL_GIT_URL = new RegExp(
  `^(?:${GIT_SCHEME}):\\/\\/(?:[^@/\\s]+@)?[^/\\s?#]+\\/[^\\s/?#]+(?:\\/[^\\s/?#]+)+$`,
  'i'
);

/**
 * 判定完整 git URL（scheme:// 或 git@host: scp 形态），要求 host 后至少 owner/repo 两段路径。
 * `https://`、`https://gitcode.com/` 这类残缺值不当作合法 URL，避免畸形值延后到上报阶段才暴露。
 */
function isFullGitUrl(input) {
  const value = String(input || '')
    .trim()
    .replace(/\/+$/, '');
  const scp = /^git@[^:/\s?#]+:[^\s/?#]+(?:\/[^\s/?#]+)+$/;
  return FULL_GIT_URL.test(value) || scp.test(value);
}

/**
 * 判定非 URL 形态的 repository 是否为合法 owner/name 短写。
 * 拼错（如 `owner`、`owner/name/extra`、`./x`）时若直接拼 host 会产出畸形 URL，
 * 故在入口 fail-fast。
 */
function isValidRepoShortName(input) {
  const segments = String(input || '')
    .trim()
    .split('/');
  // 必须恰好 owner/name 两段；段允许以 '.' 开头，但排除 '.'/'..'/空段（即 './x' 这类路径写法）
  if (segments.length !== 2) {
    return false;
  }
  return segments.every(
    (seg) => seg !== '.' && seg !== '..' && /^[A-Za-z0-9._-][\w.-]*$/.test(seg)
  );
}

/**
 * 从完整 git URL 提取 host（供 owner/name 短写拼完整 URL）：
 * - http(s)://host:port/o/r.git → host:port（端口是该协议的合法端口，保留）；
 * - ssh://git@host:2222/o/r → host（SSH 端口不能用于 https，丢弃）；
 * - git@host:path → host。解析失败返回空串。
 */
function extractHostFromGitUrl(url) {
  const value = String(url || '').trim();
  const schemeMatch = value.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(?:[^/]*@)?([^/?#]+)/);
  if (schemeMatch) {
    const host = schemeMatch[2];
    return /^(?:ssh|git|git\+ssh|ssh\+git)$/i.test(schemeMatch[1]) ? host.replace(/:\d+$/, '') : host;
  }
  const scpMatch = value.match(/^git@([^/:?#]+)/);
  if (scpMatch) {
    return scpMatch[1];
  }
  return '';
}

/**
 * 判定 git URL 是否指向指定 owner/repo（用于区分「单仓自扫」与「多仓目标仓」）。
 * 兼容 https://host/owner/repo(.git)、ssh://git@host/owner/repo、git@host:owner/repo 形态，
 * 忽略内嵌凭证、尾部斜杠、`.git` 后缀与大小写。
 */
function isRepoUrlOf(url, ownerRepo) {
  const repo = String(ownerRepo || '')
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '');
  if (!repo) {
    return false;
  }
  const value = extractCleanGitUrl(String(url || '').trim())
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const scp = value.match(/^git@[^/:?#]+:(.+)$/);
  const http = value.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+\/(.+)$/);
  const pathPart = scp ? scp[1] : http ? http[1] : '';
  return pathPart.toLowerCase() === repo.toLowerCase();
}

/**
 * 派生上报 repoUrl（repository 输入与平台/remote 推断的决策纯函数）：
 * 1. repository 为空（单仓模式）→ 透传平台上下文值（过凭证剥离）；
 * 2. repository 为完整 URL（GitCode 形态）→ 剥凭证、去尾部斜杠后作为上报值；
 * 3. repository 为 owner/name 短写（GitHub 形态）→ host 取扫描根 remote 推断的 host，
 *    推断不出按平台上下文兜底（GitHub → github.com，否则 gitcode.com），拼 https://<host>/owner/name。
 */
function resolveGitUrl(repositoryInput, platformUrl, isGitHub) {
  const input = String(repositoryInput || '').trim();
  const inferred = String(platformUrl || '').trim();
  if (!input) {
    return extractCleanGitUrl(inferred);
  }
  if (isFullGitUrl(input) || GIT_SCHEME_PREFIX.test(input)) {
    return extractCleanGitUrl(input).replace(/\/+$/, '');
  }
  const host = extractHostFromGitUrl(inferred) || (isGitHub ? 'github.com' : 'gitcode.com');
  return `https://${host}/${input}`;
}

/**
 * 净化 OBS 对象键中的仓库名段：只允许字母数字与 . _ -，拒绝路径分隔符与 `..`。
 * 非法或净化后为空时回落平台仓名，再兜底 `unknown-repo`（防 OBS key 注入）。
 */
function sanitizeRepoName(name) {
  const value = String(name || '').trim();
  if (!value) {
    return '';
  }
  const cleaned = value
    .replace(/\.git$/i, '')
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return '';
  }
  return cleaned.slice(0, 100);
}

/** 从 repository 输入（完整 URL 或短写）取末段仓名（未净化） */
function repoNameFromInput(input) {
  const value = String(input || '').trim();
  if (!value) {
    return '';
  }
  let pathPart = value;
  if (isFullGitUrl(value)) {
    const scp = value.match(/^git@[^/:]+:(.+)$/);
    const http = value.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+\/(.+)$/);
    pathPart = scp ? scp[1] : http ? http[1] : '';
  }
  const segments = pathPart
    .replace(/\/+$/, '')
    .split('/')
    .filter(Boolean);
  const lastName = segments.length > 0 ? segments[segments.length - 1] : '';
  return lastName.replace(/\.git$/i, '');
}

/**
 * 从 repository 输入取 owner/repo（完整 URL 取末两段、短写原样），供与扫描根 remote 比较，
 * 判断「扫描根是否就是目标仓的工作副本」（决定 HEAD/分支归因是否可信）。
 */
function ownerRepoFromInput(input) {
  const value = String(input || '').trim();
  if (!value) {
    return '';
  }
  if (!isFullGitUrl(value)) {
    return isValidRepoShortName(value) ? value : '';
  }
  const cleaned = extractCleanGitUrl(value)
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  const scp = cleaned.match(/^git@[^/:]+:(.+)$/);
  const http = cleaned.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]+\/(.+)$/);
  const pathPart = scp ? scp[1] : http ? http[1] : '';
  const segments = pathPart.split('/').filter(Boolean);
  return segments.length >= 2 ? `${segments[segments.length - 2]}/${segments[segments.length - 1]}` : '';
}
/**
 * 派生 OBS 路径仓名：
 * 1. repository 非空 → 取末段（`owner/repo.git` → `repo`）并净化；
 * 2. repository 缺省或净化失败 → 平台仓名净化；
 * 3. 仍为空 → `unknown-repo`。
 */
function resolveObsRepoName(repositoryInput, platformName) {
  const derived = repositoryInput ? sanitizeRepoName(repoNameFromInput(repositoryInput)) : '';
  if (derived) {
    return derived;
  }
  return sanitizeRepoName(platformName) || 'unknown-repo';
}

/**
 * 解析仓库身份 `{host, ownerRepo}`：完整 URL 取「host + 路径末两段」，owner/name 短写只取路径、
 * host 由调用方以 `fallbackHost` 注入（扫描根 remote 推断出的 host，或平台 host）。
 *
 * 存在原因：`isRepoUrlOf` 只比较路径，`https://github.com/o/r` 与 `https://gitcode.com/o/r`
 * 会被判成同一仓。归因可信度（扫描根是否就是目标仓工作副本）必须以主机 + 完整路径共同校验，
 * 否则跨主机同名仓会互相借用 HEAD / 分支（PR #39 检视意见）。
 */
function repoIdentityOf(value, fallbackHost) {
  const raw = String(value || '').trim();
  if (!raw) {
    return null;
  }
  const ownerRepo = ownerRepoFromInput(raw);
  if (!ownerRepo) {
    return null;
  }
  const host = String(extractHostFromGitUrl(raw) || fallbackHost || '')
    .trim()
    .toLowerCase();
  return { host, ownerRepo: ownerRepo.toLowerCase() };
}

/**
 * 严格同仓判定：host 与 owner/repo 必须同时相等。
 * 任一侧 host 缺失（无法从输入推断）时退化为路径比较，避免把可变形态一律判成不同仓。
 */
function sameRepoIdentity(left, right) {
  if (!left || !right) {
    return false;
  }
  if (!left.host || !right.host) {
    return left.ownerRepo === right.ownerRepo;
  }
  return left.host === right.host && left.ownerRepo === right.ownerRepo;
}

module.exports = {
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
};
