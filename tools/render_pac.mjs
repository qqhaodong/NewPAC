// Faithful Node.js port of tools/PACMerge.swift + tools/RenderPAC.swift for hosts without a Swift toolchain.
import fs from 'node:fs';

class InvalidRules extends Error {}

const DOMAIN_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function readDomainArray(name, script) {
  const re = new RegExp('^[ \\t]*var[ \\t]+' + name + '[ \\t]*=[ \\t]*(\\[[^\\r\\n]*\\])[ \\t]*;', 'gmd');
  const matches = [...script.matchAll(re)];
  if (matches.length !== 1) throw new InvalidRules(`无法识别 PAC 规则数组 ${name}。`);
  const m = matches[0];
  let values;
  try {
    values = JSON.parse(m[1]);
  } catch {
    throw new InvalidRules(`无法识别 PAC 规则数组 ${name}。`);
  }
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'string')) {
    throw new InvalidRules(`无法识别 PAC 规则数组 ${name}。`);
  }
  return { values, insertAt: m.indices[1][1] - 1 };
}

function supplementalDomains(name, script, localTLDs = false) {
  const out = new Set();
  for (const value of readDomainArray(name, script).values) {
    const domain = localTLDs && value.startsWith('.') ? value.slice(1) : value;
    const valid = DOMAIN_RE.test(domain);
    if (!valid || Buffer.byteLength(domain, 'utf8') > 253 ||
        (localTLDs && !(value.startsWith('.') && !domain.includes('.')))) {
      throw new InvalidRules(`PAC 数组 ${name} 包含无效域名。`);
    }
    out.add(domain.toLowerCase());
  }
  return out;
}

function covered(domain, suffixes) {
  let candidate = domain;
  for (;;) {
    if (suffixes.has(candidate)) return true;
    const dot = candidate.indexOf('.');
    if (dot === -1) return false;
    candidate = candidate.slice(dot + 1);
  }
}

function isWithin(domain, suffix) {
  return domain === suffix || domain.endsWith('.' + suffix);
}

function overlaps(domain, suffixes) {
  if (covered(domain, suffixes)) return true;
  for (const s of suffixes) if (isWithin(s, domain)) return true;
  return false;
}

function removeCoveredDescendants(domains) {
  const kept = [];
  for (const domain of domains) {
    const dot = domain.indexOf('.');
    if (dot === -1 || !covered(domain.slice(dot + 1), domains)) kept.push(domain);
  }
  return kept.sort();
}

function insertionFor(values, domains) {
  if (domains.length === 0) return '';
  const separator = values.length === 0 ? '' : ', ';
  return separator + domains.map((d) => `"${d}"`).join(', ');
}

export function merge(base, supplement) {
  const direct = readDomainArray('directDomainSuffixes', base);
  const proxy = readDomainArray('proxyDomainSuffixes', base);
  const baseDirectExact = new Set(readDomainArray('directDomainExacts', base).values);
  const baseProxyExact = new Set(readDomainArray('proxyDomainExacts', base).values);
  const baseDirect = new Set(direct.values);
  const baseProxy = new Set(proxy.values);

  const extraDirect = supplementalDomains('directDomains', supplement);
  const extraProxy = supplementalDomains('domainsUsingProxy', supplement);
  const extraLocal = supplementalDomains('localTlds', supplement, true);

  // The base tests proxy rules first, so only its effective direct rules need protection.
  const baseDirectProtected = new Set([...baseDirect].filter((d) => !covered(d, baseProxy)));
  const baseExactProtected = [...baseDirectExact].filter(
    (d) => !baseProxyExact.has(d) && !covered(d, baseProxy));
  const directCandidates = new Set(
    [...extraDirect, ...extraLocal].filter((d) => !covered(d, baseDirect) && !covered(d, baseProxy)));
  const proxyCandidates = [...extraProxy].filter((domain) =>
    !covered(domain, baseProxy) &&
    !overlaps(domain, baseDirectProtected) &&
    !baseExactProtected.some((e) => isWithin(e, domain)) &&
    !overlaps(domain, extraDirect));
  const directAdditions = removeCoveredDescendants(directCandidates);
  const proxyAdditions = removeCoveredDescendants(proxyCandidates);

  const insertions = [];
  if (directAdditions.length) insertions.push({ index: direct.insertAt, text: insertionFor(direct.values, directAdditions) });
  if (proxyAdditions.length) insertions.push({ index: proxy.insertAt, text: insertionFor(proxy.values, proxyAdditions) });
  insertions.sort((a, b) => a.index - b.index);

  let result = '';
  let cursor = 0;
  for (const ins of insertions) {
    result += base.slice(cursor, ins.index);
    result += ins.text;
    cursor = ins.index;
  }
  result += base.slice(cursor);
  return { script: result, directAdded: directAdditions.length, proxyAdded: proxyAdditions.length, directAdditions, proxyAdditions };
}

const args = process.argv.slice(2);
if (args.length !== 3) {
  process.stderr.write('用法为 newpac-render.mjs <cn-pac> <gfw-pac> <输出文件>\n');
  process.exit(2);
}
const base = fs.readFileSync(args[0], 'utf8');
const supplement = fs.readFileSync(args[1], 'utf8');
const result = merge(base, supplement);
fs.writeFileSync(args[2], Buffer.from(result.script, 'utf8'));
process.stdout.write(`direct +${result.directAdded}, proxy +${result.proxyAdded}\n`);
