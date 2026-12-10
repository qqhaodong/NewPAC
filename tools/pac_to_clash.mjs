// Convert proxy.pac rule arrays into Clash rules in the CatNet inline format.
// Precedence follows the PAC: private IP -> proxy domains -> direct domains -> default.
// Usage: node pac_to_clash.mjs <proxy.pac> <out.yaml> [--group NAME] [--no-ip-rules]
import fs from 'node:fs';

const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith('--'));
if (positional.length < 2) {
  process.stderr.write('用法为 pac_to_clash.mjs <proxy.pac> <输出文件> [--group 策略组名] [--no-ip-rules]\n');
  process.exit(2);
}
const [pacPath, outPath] = positional;
const groupIndex = args.indexOf('--group');
const group = groupIndex >= 0 ? args[groupIndex + 1] : 'PROXY';
if (!group || group.startsWith('--')) {
  process.stderr.write('--group 需要跟一个策略组名。\n');
  process.exit(2);
}

const pac = fs.readFileSync(pacPath, 'utf8');

function readArray(name) {
  const re = new RegExp('^[ \\t]*var[ \\t]+' + name + '[ \\t]*=[ \\t]*(\\[[^\\r\\n]*\\])[ \\t]*;', 'gm');
  const matches = [...pac.matchAll(re)];
  if (matches.length !== 1) throw new Error(`无法识别 PAC 规则数组 ${name}。`);
  const values = JSON.parse(matches[0][1]);
  if (values.some((v) => typeof v !== 'string')) throw new Error(`数组 ${name} 含非字符串项。`);
  return values;
}

const directSuffixes = readArray('directDomainSuffixes');
const directExacts = readArray('directDomainExacts');
const proxySuffixes = readArray('proxyDomainSuffixes');
const proxyExacts = readArray('proxyDomainExacts');

// Mirrors isPrivateIp() in the PAC template.
const ipRules = args.includes('--no-ip-rules') ? [] : [
  'IP-CIDR,10.0.0.0/8,DIRECT,no-resolve',
  'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
  'IP-CIDR,169.254.0.0/16,DIRECT,no-resolve',
  'IP-CIDR,172.16.0.0/12,DIRECT,no-resolve',
  'IP-CIDR,192.168.0.0/16,DIRECT,no-resolve',
  'IP-CIDR6,::1/128,DIRECT,no-resolve',
  'IP-CIDR6,::/128,DIRECT,no-resolve',
  'IP-CIDR6,fc00::/7,DIRECT,no-resolve',
  'IP-CIDR6,fe80::/10,DIRECT,no-resolve',
];

const quoted = (rule) => `    - '${rule.replace(/'/g, "\\'")}'`;
const rules = [];
for (const rule of ipRules) rules.push(rule);
for (const d of proxySuffixes) rules.push(`DOMAIN-SUFFIX,${d},${group}`);
for (const d of proxyExacts) rules.push(`DOMAIN,${d},${group}`);
for (const d of directSuffixes) rules.push(`DOMAIN-SUFFIX,${d},DIRECT`);
for (const d of directExacts) rules.push(`DOMAIN,${d},DIRECT`);
rules.push(`MATCH,${group}`);

const header = [
  '# Generated from NewPAC proxy.pac, rule format aligned with the CatNet subscription.',
  `# Source: ${pacPath.replace(/\\/g, '/').split('/').pop()}`,
  `# Counts: direct ${directSuffixes.length} suffixes + ${directExacts.length} exacts, proxy ${proxySuffixes.length} suffixes + ${proxyExacts.length} exacts.`,
  'rules:',
];
fs.writeFileSync(outPath, Buffer.from(header.concat(rules.map(quoted)).join('\n') + '\n', 'utf8'));
process.stdout.write(`rules: ${rules.length} written to ${outPath}\n`);
