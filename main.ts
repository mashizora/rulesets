import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { parse } from "yaml";

const ipSource = "https://gaoyifan.github.io/china-operator-ip/china46.txt";
const domainSource =
  "https://github.com/v2fly/domain-list-community/releases/latest/download/dlc.dat_plain.yml";

const ipTypes = new Map([
  [4, "ip-cidr"],
  [6, "ip6-cidr"],
]);

type DomainList = { name: string; length: number; rules: string[] };
type SingBoxRule = { ip_cidr: string[] } | { domain?: string[]; domain_suffix: string[] };

async function download(url: string): Promise<string> {
  console.log("Downloading", url);
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (response.status !== 200) throw new Error(`download ${url}: HTTP ${response.status}`);
  return response.text();
}

function before(text: string, separator: string): string {
  const index = text.indexOf(separator);
  if (index === -1) return text;
  return text.slice(0, index);
}

function direct(type: string, value: string): string {
  return `${type},${value},direct\n`;
}

function formatRules(rule: SingBoxRule, lines: string[]) {
  const json = JSON.stringify({ version: 1, rules: [rule] }, null, 2);
  return { json: json + "\n", snippet: lines.join("") };
}

function buildGeoIP(text: string) {
  const prefixes: string[] = [];
  const lines: string[] = [];

  for (const line of text.split("\n")) {
    const prefix = before(line, "#").trim();
    if (!prefix) continue;

    const address = before(prefix, "/");
    const type = ipTypes.get(isIP(address));
    if (!type) throw new Error(`invalid IP: ${address}`);

    prefixes.push(prefix);
    lines.push(direct(type, prefix));
  }

  if (!prefixes.length) throw new Error("empty IP list");
  return formatRules({ ip_cidr: prefixes }, lines);
}

function readDomainRules(text: string): string[] {
  const catalog: { lists: DomainList[] } = parse(text);
  const list = catalog.lists.find((item) => item.name === "geolocation-cn");
  if (!list) throw new Error("missing geolocation-cn list");
  if (!Array.isArray(list.rules) || list.length !== list.rules.length) {
    throw new Error("geolocation-cn rule count does not match length");
  }
  return list.rules;
}

function hasParentSuffix(name: string, suffixes: ReadonlySet<string>): boolean {
  for (let dot = name.indexOf("."); dot !== -1; dot = name.indexOf(".", dot + 1)) {
    if (suffixes.has(name.slice(dot + 1))) return true;
  }
  return false;
}

function buildGeosite(text: string) {
  const suffixes = new Set(["cn"]);
  const exact = new Set<string>();
  const groups = new Map([
    ["domain", suffixes],
    ["full", exact],
  ]);

  for (const entry of readDomainRules(text)) {
    const rule = before(entry, ":@");
    const [kind, name] = rule.split(":", 2);
    if (kind === "regexp" || kind === "keyword") continue;

    const group = kind && groups.get(kind);
    if (!group || !name) throw new Error(`invalid geolocation-cn rule: ${entry}`);
    group.add(name);
  }

  if (suffixes.size === 1 && !exact.size) throw new Error("geolocation-cn has no usable domain rules");

  // Only suffix rules cover descendants, regardless of their order in the source.
  const domain = [...exact]
    .filter((name) => !suffixes.has(name) && !hasParentSuffix(name, suffixes))
    .sort();
  const domain_suffix = [...suffixes]
    .filter((name) => name !== "cn" && !hasParentSuffix(name, suffixes))
    .sort();
  domain_suffix.unshift("cn");
  const lines: string[] = [];
  for (const name of domain_suffix) lines.push(direct("host-suffix", name));
  for (const name of domain) lines.push(direct("host", name));

  if (!domain.length) return formatRules({ domain_suffix }, lines);
  return formatRules({ domain, domain_suffix }, lines);
}

function publish(files: Record<string, string>) {
  const outputDir = "dist";
  mkdirSync(outputDir, { recursive: true });
  const stage = mkdtempSync(join(outputDir, ".rulesets-"));
  const pending = [];

  try {
    for (const [path, content] of Object.entries(files)) {
      const source = join(stage, path);
      const target = join(outputDir, path);
      mkdirSync(dirname(source), { recursive: true });
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(source, content);
      pending.push({ source, target });
    }

    for (const { source, target } of pending) {
      renameSync(source, target);
      console.log(target);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

async function main() {
  const geoip = buildGeoIP(await download(ipSource));
  const geosite = buildGeosite(await download(domainSource));

  publish({
    "sing-box/geoip-cn.json": geoip.json,
    "sing-box/geosite-cn.json": geosite.json,
    "quantumultx/geoip-cn.snippet": geoip.snippet,
    "quantumultx/geosite-cn.snippet": geosite.snippet,
  });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
