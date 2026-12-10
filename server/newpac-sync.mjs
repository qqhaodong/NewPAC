#!/usr/bin/env node
// Server-side NewPAC pipeline: check upstream releases, re-merge proxy.pac,
// regenerate the derived Clash rules, push to GitHub, and optionally rewrite the
// served subscription file. Reuses tools/render_pac.mjs and tools/pac_to_clash.mjs
// so there is one source of truth for the merge and conversion logic.
//
//   node server/newpac-sync.mjs [--dry-run] [--no-push] [--repo PATH]
//
// Configuration comes from the environment (see server/newpac-sync.example.env).
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

if (Number(process.versions.node.split('.')[0]) < 18) {
  process.stderr.write('needs Node.js 18 or newer for fetch\n');
  process.exit(1);
}

const cfg = {
  repo: process.env.NEWPAC_REPO || '/opt/newpac/NewPAC',
  branch: process.env.NEWPAC_BRANCH || 'main',
  remote: process.env.NEWPAC_REMOTE || 'origin',
  work: process.env.NEWPAC_WORK || '/var/lib/newpac-sync',
  log: process.env.NEWPAC_LOG || '/var/log/newpac-sync.log',
  git: process.env.NEWPAC_GIT || 'git',
  node: process.env.NEWPAC_NODE || process.execPath,
  authorName: process.env.NEWPAC_AUTHOR_NAME || 'qqhaodong',
  authorEmail: process.env.NEWPAC_AUTHOR_EMAIL || 'qqhaodong@163.com',
  cnRepo: 'zed76r/cn-pac',
  cnAsset: 'proxy-metacubex.pac',
  gfwRepo: 'yangmengli/pac',
  gfwAsset: 'gfw.pac',
  clashGroup: process.env.NEWPAC_CLASH_GROUP || 'PROXY',
  rulesRel: 'clash/newpac-rules.yaml',
  rulesExport: process.env.NEWPAC_RULES_EXPORT || '',
  subFile: process.env.NEWPAC_SUB_FILE || '',
  maxRemovalRatio: Number(process.env.NEWPAC_MAX_REMOVAL_RATIO || '0.10'),
  networkAttempts: Number(process.env.NEWPAC_NETWORK_ATTEMPTS || '3'),
  pushTimeoutMs: Number(process.env.NEWPAC_PUSH_TIMEOUT_MS || '240000'),
};

const argv = process.argv.slice(2);
const flags = {
  dryRun: argv.includes('--dry-run'),
  noPush: argv.includes('--no-push'),
  repo: (() => { const i = argv.indexOf('--repo'); return i >= 0 ? argv[i + 1] : null; })(),
};
if (flags.repo) cfg.repo = flags.repo;
cfg.dryRun = flags.dryRun;

function log(message, level = 'INFO') {
  const line = `${new Date().toISOString().replace('T', ' ').slice(0, 19)}  [${level}]  ${message}`;
  console.log(line);
  try {
    fs.appendFileSync(cfg.log, line + '\n');
    if (cfg.dryRun) fs.appendFileSync(cfg.log + '.dry', line + '\n');
  } catch { /* logging must never break the run */ }
}

function git(args, { allowFail = false, timeout = 120000 } = {}) {
  const r = spawnSync(cfg.git, ['-C', cfg.repo, ...args], {
    encoding: 'utf8', timeout,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const output = ((r.stdout || '') + (r.stderr || '')).split('\n').map((l) => l.trim()).filter(Boolean);
  if (r.error) throw new Error(`git ${args.join(' ')} error: ${r.error.message}`);
  if (r.status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed (${r.status}): ${output.join(' | ')}`);
  }
  return { status: r.status, output };
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const blobOf = (file) => git(['hash-object', '-t', 'blob', '--no-filters', '--', file]).output[0];
const headBlob = (rel) => git(['rev-parse', `HEAD:${rel}`], { allowFail: true }).output.join('');

async function withRetry(label, action) {
  let last;
  for (let attempt = 1; attempt <= cfg.networkAttempts; attempt++) {
    try { return await action(); }
    catch (e) {
      last = e;
      log(`${label} attempt ${attempt}/${cfg.networkAttempts} failed: ${e.message}`, 'WARN');
      if (attempt < cfg.networkAttempts) await new Promise((r) => setTimeout(r, 15000 * attempt));
    }
  }
  throw last;
}

async function latestRelease(repo, assetName) {
  return withRetry(`release lookup ${repo}`, async () => {
    const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=15`, {
      headers: { 'User-Agent': 'newpac-sync', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(60000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from the GitHub API`);
    for (const release of await res.json()) {
      if (release.draft || release.prerelease) continue;
      const asset = (release.assets || []).find((a) => a.name === assetName);
      if (asset) return { tag: release.tag_name, url: asset.browser_download_url, size: asset.size };
    }
    throw new Error(`no release with asset ${assetName}`);
  });
}

async function download(url, dest, expectSize, label) {
  return withRetry(`download ${label}`, async () => {
    const res = await fetch(url, { headers: { 'User-Agent': 'newpac-sync' }, signal: AbortSignal.timeout(300000), redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (expectSize && buf.length !== expectSize) {
      throw new Error(`size mismatch: got ${buf.length}, GitHub reports ${expectSize}`);
    }
    fs.writeFileSync(dest, buf);
    return sha256(dest);
  });
}

function arrayMembers(text, name) {
  const m = text.match(new RegExp('^[ \\t]*var[ \\t]+' + name + '[ \\t]*=[ \\t]*(\\[[^\\r\\n]*\\])[ \\t]*;', 'm'));
  return m ? JSON.parse(m[1]) : null;
}

function checkPac(file, minDirect, opts = {}) {
  const text = fs.readFileSync(file, 'utf8');
  const direct = arrayMembers(text, 'directDomainSuffixes');
  const proxy = arrayMembers(text, 'proxyDomainSuffixes');
  if (!/function\s+FindProxyForURL/.test(text)) throw new Error(`${path.basename(file)} is missing FindProxyForURL`);
  if (!/%mixed-port%/.test(text)) throw new Error(`${path.basename(file)} is missing the %mixed-port% placeholder`);
  // Only generated output is checked for endings: a Windows checkout holds CRLF in the working tree.
  if (!opts.allowCRLF && /\r/.test(text)) throw new Error(`${path.basename(file)} contains CRLF, LF only is expected`);
  if (!direct || !proxy) throw new Error(`${path.basename(file)} is missing a rule array`);
  if (direct.length < minDirect || proxy.length < 1) {
    throw new Error(`unexpected counts in ${path.basename(file)}: direct ${direct.length} / proxy ${proxy.length}`);
  }
  return { direct: direct.length, proxy: proxy.length };
}

function refreshSubscriptionFile(rulesFile) {
  const conf = fs.readFileSync(cfg.subFile, 'utf8').replace(/\r\n/g, '\n');
  const rulesText = fs.readFileSync(rulesFile, 'utf8');
  const body = rulesText.split('\n').filter((l) => /^ {4}- '/.test(l)).map((l) => l.trim().slice(3, -1));
  const match = body.filter((r) => r.startsWith('MATCH,'));
  if (body.length < 1000 || match.length !== 1) throw new Error('rule list failed validation before the subscription refresh');
  const group = match[0].split(',')[1];
  const head = conf.split('\n');
  const cut = head.findIndex((l) => l.startsWith('rules:'));
  if (cut < 1) throw new Error('no top-level rules: section in the subscription file');
  const headText = head.slice(0, cut).join('\n');
  if (!new RegExp('name:\\s*' + group + '\\b').test(headText)) {
    throw new Error(`proxy group ${group} is missing from the subscription file`);
  }
  const built = `${headText}\nrules:\n    # NewPAC rules, generated from proxy.pac\n` +
    body.map((r) => `    - '${r}'`).join('\n') + '\n';
  if (built === conf) { log('subscription file already current'); return; }
  if (cfg.dryRun) { log(`dry-run: would rewrite ${cfg.subFile} with ${body.length} rules`); return; }
  fs.copyFileSync(cfg.subFile, cfg.subFile + '.bak-newpac');
  const tmp = cfg.subFile + '.newpac-tmp';
  fs.writeFileSync(tmp, built);
  fs.renameSync(tmp, cfg.subFile);
  log(`subscription refreshed: ${cfg.subFile} (${body.length} rules, group ${group})`);
}

fs.mkdirSync(cfg.work, { recursive: true });
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
let summary = 'no commit';
let needPush = false;

try {
  log(`=== sync start (repo ${cfg.repo}, node ${process.version}) ===`);
  if (!fs.existsSync(path.join(cfg.repo, 'tools', 'render_pac.mjs'))) {
    throw new Error(`${cfg.repo} does not look like a NewPAC checkout`);
  }
  const dirty = git(['status', '--porcelain']).output;
  if (dirty.length) throw new Error(`working tree is not clean, refusing to overwrite: ${dirty.join('; ')}`);

  const fetchRes = git(['fetch', cfg.remote, cfg.branch], { allowFail: true, timeout: 180000 });
  if (fetchRes.status !== 0) {
    log(`git fetch failed, remote state unknown: ${fetchRes.output.join(' | ')}`, 'WARN');
    needPush = true;
  } else {
    // Keep this clone level with GitHub; a diverged clone would pile up commits that can never push.
    const pull = git(['pull', '--ff-only', cfg.remote, cfg.branch], { allowFail: true, timeout: 180000 });
    if (pull.status !== 0) {
      throw new Error(`git pull --ff-only failed, this clone has diverged from ${cfg.remote}: ${pull.output.join(' | ')}`);
    }
    if (git(['rev-list', '--count', `${cfg.remote}/${cfg.branch}..${cfg.branch}`]).output[0] !== '0') {
      log('local commits are ahead of the remote');
      needPush = true;
    }
  }

  const history = git(['log', '-n', '40', '--pretty=%s%n%b']).output.join('\n');
  const pinned = {
    cn: history.match(/zed76r\/cn-pac\s+(\S+)\s+proxy-metacubex\.pac\s+SHA-256\s+([0-9a-f]{64})/),
    gfw: history.match(/yangmengli\/pac\s+(\S+)\s+gfw\.pac\s+SHA-256\s+([0-9a-f]{64})/),
  };
  if (!pinned.cn || !pinned.gfw) throw new Error('cannot parse pinned upstream versions from commit history');

  const cnLatest = await latestRelease(cfg.cnRepo, cfg.cnAsset);
  const gfwLatest = await latestRelease(cfg.gfwRepo, cfg.gfwAsset);
  log(`latest upstream ${cnLatest.tag} / ${gfwLatest.tag}; repo pins ${pinned.cn[1]} / ${pinned.gfw[1]}`);
  const changed = cnLatest.tag !== pinned.cn[1] || gfwLatest.tag !== pinned.gfw[1];

  if (changed) {
    const cnPath = path.join(cfg.work, `${cnLatest.tag}-${cfg.cnAsset}`);
    const gfwPath = path.join(cfg.work, `${gfwLatest.tag}-${cfg.gfwAsset}`);
    const cnHash = await download(cnLatest.url, cnPath, cnLatest.size, cfg.cnAsset);
    const gfwHash = await download(gfwLatest.url, gfwPath, gfwLatest.size, cfg.gfwAsset);
    log(`download verified ${cfg.cnAsset} ${cnHash}`);
    log(`download verified ${cfg.gfwAsset} ${gfwHash}`);
    if (cnLatest.tag === pinned.cn[1] && cnHash !== pinned.cn[2]) log(`${cfg.cnRepo} republished ${cnLatest.tag}`, 'WARN');
    if (gfwLatest.tag === pinned.gfw[1] && gfwHash !== pinned.gfw[2]) log(`${cfg.gfwRepo} republished ${gfwLatest.tag}`, 'WARN');

    const base = checkPac(cnPath, 100);
    log(`base counts: direct ${base.direct} / proxy ${base.proxy}`);

    const rendered = path.join(cfg.work, `proxy.${stamp}.pac`);
    const render = spawnSync(cfg.node, [path.join(cfg.repo, 'tools', 'render_pac.mjs'), cnPath, gfwPath, rendered], { encoding: 'utf8' });
    if (render.status !== 0) throw new Error(`merge render failed: ${render.stderr}`);
    log(`merge output: ${(render.stdout || '').trim()}`);

    const pacFile = path.join(cfg.repo, 'proxy.pac');
    const oldCounts = checkPac(pacFile, 100, { allowCRLF: true });
    const minDirect = Math.max(100, Math.floor(oldCounts.direct * (1 - cfg.maxRemovalRatio)));
    const newCounts = checkPac(rendered, minDirect);
    if (newCounts.proxy < Math.floor(oldCounts.proxy * (1 - cfg.maxRemovalRatio))) {
      throw new Error(`proxy rules dropped from ${oldCounts.proxy} to ${newCounts.proxy}, keeping previous result`);
    }
    log(`counts: direct ${oldCounts.direct} -> ${newCounts.direct}, proxy ${oldCounts.proxy} -> ${newCounts.proxy}`);

    if (blobOf(rendered) === headBlob('proxy.pac')) {
      log('merged result identical to the committed proxy.pac');
    } else if (cfg.dryRun) {
      log(`dry-run: would commit proxy.pac (direct ${newCounts.direct})`);
      summary = 'dryrun';
    } else {
      fs.writeFileSync(pacFile, fs.readFileSync(rendered));
      git(['add', '--', 'proxy.pac']);
      const message = `chore(pac): update merged proxy rules\n\n` +
        `${cfg.cnRepo} ${cnLatest.tag} ${cfg.cnAsset} SHA-256 ${cnHash}\n` +
        `${cfg.gfwRepo} ${gfwLatest.tag} ${cfg.gfwAsset} SHA-256 ${gfwHash}`;
      git(['-c', `user.name=${cfg.authorName}`, '-c', `user.email=${cfg.authorEmail}`,
           'commit', '--author', `${cfg.authorName} <${cfg.authorEmail}>`, '-m', message]);
      log(`committed ${git(['rev-parse', '--short', 'HEAD']).output[0]}`);
      summary = `updated (direct ${newCounts.direct})`;
      needPush = true;
    }
  }

  const rulesFile = path.join(cfg.repo, cfg.rulesRel);
  const candidate = path.join(cfg.work, `rules.${stamp}.yaml`);
  const conv = spawnSync(cfg.node, [path.join(cfg.repo, 'tools', 'pac_to_clash.mjs'),
    path.join(cfg.repo, 'proxy.pac'), candidate, '--group', cfg.clashGroup], { encoding: 'utf8' });
  if (conv.status !== 0) throw new Error(`clash rules render failed: ${conv.stderr}`);
  log(`clash rules: ${(conv.stdout || '').trim()}`);
  if (!fs.existsSync(rulesFile) || blobOf(candidate) !== blobOf(rulesFile)) {
    if (cfg.dryRun) {
      log('dry-run: would commit the regenerated Clash rules');
    } else {
      fs.mkdirSync(path.dirname(rulesFile), { recursive: true });
      fs.writeFileSync(rulesFile, fs.readFileSync(candidate));
      git(['add', '--', cfg.rulesRel]);
      if (git(['diff', '--cached', '--name-only']).output.length) {
        git(['-c', `user.name=${cfg.authorName}`, '-c', `user.email=${cfg.authorEmail}`,
            'commit', '-m', 'chore(clash): regenerate rules from proxy.pac']);
        log(`committed ${git(['rev-parse', '--short', 'HEAD']).output[0]}`);
        needPush = true;
        if (summary === 'no commit') summary = 'rules regenerated';
      }
    }
  } else {
    log('clash rules unchanged');
  }

  if (cfg.rulesExport) {
    const src = path.join(cfg.repo, cfg.rulesRel);
    const text = fs.readFileSync(src, 'utf8');
    const body = text.split('\n').filter((l) => /^ {4}- '/.test(l));
    const match = body.filter((l) => /'MATCH,/.test(l));
    if (body.length < 1000 || match.length !== 1) {
      throw new Error(`refusing to export rules: ${body.length} lines, ${match.length} MATCH`);
    }
    if (fs.existsSync(cfg.rulesExport) && fs.readFileSync(cfg.rulesExport, 'utf8') === text) {
      log(`rules export already current: ${cfg.rulesExport}`);
    } else if (cfg.dryRun) {
      log(`dry-run: would export ${body.length} rules to ${cfg.rulesExport}`);
    } else {
      fs.mkdirSync(path.dirname(cfg.rulesExport), { recursive: true });
      const tmp = cfg.rulesExport + '.tmp';
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, cfg.rulesExport);
      log(`rules exported: ${cfg.rulesExport} (${body.length} rules)`);
    }
  }

  if (cfg.subFile) {
    if (fs.existsSync(cfg.subFile)) refreshSubscriptionFile(rulesFile);
    else log(`subscription file ${cfg.subFile} not found, skipped`, 'WARN');
  }

  if (flags.dryRun || flags.noPush) {
    log(`skipping push (dryRun=${flags.dryRun}, noPush=${flags.noPush})`);
  } else if (needPush) {
    const push = git(['-c', 'credential.interactive=false', 'push', cfg.remote, `HEAD:${cfg.branch}`],
      { allowFail: true, timeout: cfg.pushTimeoutMs });
    if (push.status === 0) {
      log(`pushed to ${cfg.remote}/${cfg.branch}`);
    } else {
      log(`push failed: ${push.output.join(' | ')}`, 'WARN');
      log('the commits stay local; the next run retries. Check the PAT or deploy key on this host.', 'WARN');
    }
  }
  log(`=== sync end (${summary}) ===`);
}
catch (err) {
  log(`sync failed: ${err.message}`, 'ERROR');
  log('previous proxy.pac kept, nothing committed.', 'ERROR');
  log('=== sync end (failed) ===');
  process.exit(1);
}
