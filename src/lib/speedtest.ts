// CrossNet 测速核心库
// 纯函数式设计：所有方法都返回 Promise，不依赖 DOM 状态

export interface PingNode {
  id: string;
  name: string;
  host: string;
  region: 'us' | 'jp' | 'eu' | 'sea' | 'hk' | 'cn';
  scope: 'international' | 'domestic';
}

export const PING_NODES: PingNode[] = [
  { id: 'google', name: '美西 Google', host: 'https://www.google.com', region: 'us', scope: 'international' },
  { id: 'cloudflare', name: '美西 Cloudflare', host: 'https://www.cloudflare.com', region: 'us', scope: 'international' },
  { id: 'amazon-jp', name: '日本 Amazon', host: 'https://www.amazon.co.jp', region: 'jp', scope: 'international' },
  { id: 'bbc', name: '欧洲 BBC', host: 'https://www.bbc.co.uk', region: 'eu', scope: 'international' },
  { id: 'shopee', name: '东南亚 Shopee', host: 'https://shopee.sg', region: 'sea', scope: 'international' },
  { id: 'hkjc', name: '香港 HKJC', host: 'https://www.hkjc.com', region: 'hk', scope: 'international' },
  { id: 'baidu', name: '国内 百度', host: 'https://www.baidu.com', region: 'cn', scope: 'domestic' },
  { id: 'aliyun', name: '国内 阿里云', host: 'https://www.aliyun.com', region: 'cn', scope: 'domestic' },
];

export interface PingResult {
  node: PingNode;
  samples: number[];
  median: number;
  jitter: number;
  failed: number;
}

export interface DownloadResult {
  bytes: number;
  durationMs: number;
  peakMbps: number;
  avgMbps: number;
}

export interface NetInfo {
  ip?: string;
  city?: string;
  country?: string;
  org?: string;
  connectionType?: string;
  effectiveType?: string;
  downlink?: number;
  ua?: string;
  failed?: boolean;
}

export interface ScenarioVerdict {
  name: string;
  status: 'ok' | 'warn' | 'bad';
  reason: string;
}

// 单次 ping。fetch favicon.ico + no-cors，仅用 performance.now() 测时间差
export async function pingOnce(node: PingNode, timeoutMs = 5000): Promise<number | null> {
  const url = `${node.host}/favicon.ico?_=${Math.random()}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const start = performance.now();
  try {
    await fetch(url, {
      method: 'GET',
      mode: 'no-cors',
      cache: 'no-store',
      signal: ctrl.signal,
      referrerPolicy: 'no-referrer',
    });
    return performance.now() - start;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// N 次采样取中位数 + 标准差（抖动）
export async function pingMedian(node: PingNode, count = 10): Promise<PingResult> {
  // 首次 warmup 不计入（DNS + TCP + TLS 建立）
  await pingOnce(node);
  const samples: number[] = [];
  let failed = 0;
  for (let i = 0; i < count; i++) {
    const t = await pingOnce(node);
    if (t === null) failed++;
    else samples.push(t);
  }
  if (samples.length === 0) {
    return { node, samples: [], median: -1, jitter: -1, failed };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
  const mean = samples.reduce((s, x) => s + x, 0) / samples.length;
  const variance = samples.reduce((s, x) => s + (x - mean) ** 2, 0) / samples.length;
  return { node, samples, median, jitter: Math.sqrt(variance), failed };
}

// 并发对所有节点测 ping（每节点内部串行 N 次）
export async function pingAll(
  nodes: PingNode[] = PING_NODES,
  onNodeDone?: (r: PingResult) => void,
): Promise<PingResult[]> {
  const tasks = nodes.map(async (n) => {
    const r = await pingMedian(n);
    onNodeDone?.(r);
    return r;
  });
  return Promise.all(tasks);
}

// 下载测速：Cloudflare Speed Test 公开 endpoint，CORS 友好
// 默认 10MB 测试包：1 Mbps 网络 80s 太慢、所以加 timeout 守底；快网 100 Mbps 下 0.8s 也够算
export async function downloadSpeed(
  bytes = 10_000_000,
  timeoutMs = 25_000,
  onProgress?: (received: number, elapsed: number) => void,
): Promise<DownloadResult> {
  const url = `https://speed.cloudflare.com/__down?bytes=${bytes}&_=${Math.random()}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const start = performance.now();
  try {
    const resp = await fetch(url, { cache: 'no-store', signal: ctrl.signal });
    if (!resp.body) throw new Error('No response body');
    const reader = resp.body.getReader();
    let received = 0;
    let lastBucketStart = start;
    let lastBucketBytes = 0;
    let peakMbps = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      const now = performance.now();
      onProgress?.(received, now - start);
      if (now - lastBucketStart >= 500) {
        const bucketBytes = received - lastBucketBytes;
        const bucketSec = (now - lastBucketStart) / 1000;
        const mbps = (bucketBytes * 8) / bucketSec / 1_000_000;
        if (mbps > peakMbps) peakMbps = mbps;
        lastBucketStart = now;
        lastBucketBytes = received;
      }
    }
    const totalSec = (performance.now() - start) / 1000;
    const avgMbps = (received * 8) / totalSec / 1_000_000;
    return {
      bytes: received,
      durationMs: totalSec * 1000,
      peakMbps: Math.max(peakMbps, avgMbps),
      avgMbps,
    };
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') {
      throw new Error(`下载超时（${timeoutMs / 1000}s）`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// 网络信息：IP/ISP/连接类型
// 用 ipwho.is（免费 + 浏览器 CORS 友好 + 无需 API key）
export async function fetchNetInfo(): Promise<NetInfo> {
  const info: NetInfo = {};
  try {
    const r = await fetch('https://ipwho.is/', { cache: 'no-store' });
    if (r.ok) {
      const j = await r.json();
      if (j.success !== false) {
        info.ip = j.ip;
        info.city = j.city;
        info.country = j.country;
        info.org = j.connection?.isp ?? j.connection?.org ?? undefined;
      } else {
        info.failed = true;
      }
    } else {
      info.failed = true;
    }
  } catch {
    info.failed = true;
  }
  const conn = (navigator as { connection?: { type?: string; effectiveType?: string; downlink?: number } }).connection;
  if (conn) {
    info.connectionType = conn.type;
    info.effectiveType = conn.effectiveType;
    info.downlink = conn.downlink;
  }
  info.ua = navigator.userAgent;
  return info;
}

const minMedian = (arr: PingResult[]): number =>
  arr.length === 0 ? Infinity : Math.min(...arr.map((p) => p.median));
const avgMedian = (arr: PingResult[]): number =>
  arr.length === 0 ? Infinity : arr.reduce((s, p) => s + p.median, 0) / arr.length;
const maxJitter = (arr: PingResult[]): number =>
  arr.length === 0 ? Infinity : Math.max(...arr.map((p) => p.jitter));

// 6 个跨境场景评级
export function scoreScenarios(
  pings: PingResult[],
  download: DownloadResult | null,
): ScenarioVerdict[] {
  const valid = pings.filter((p) => p.median > 0);
  const us = valid.filter((p) => p.node.region === 'us');
  const eu = valid.filter((p) => p.node.region === 'eu');
  const jp = valid.filter((p) => p.node.region === 'jp');
  const sea = valid.filter((p) => p.node.region === 'sea');
  const intl = valid.filter((p) => p.node.scope === 'international');

  const usMin = minMedian(us);
  const intlAvg = avgMedian(intl);
  const intlJitterMax = maxJitter(intl);
  const dlAvg = download?.avgMbps ?? 0;

  const make = (
    name: string,
    status: 'ok' | 'warn' | 'bad',
    reason: string,
  ): ScenarioVerdict => ({ name, status, reason });

  const fmt = (n: number): string => (n === Infinity ? '—' : n.toFixed(0));

  return [
    // YouTube/Netflix 4K
    dlAvg >= 25 && intlJitterMax <= 30
      ? make('YouTube / Netflix 4K', 'ok', `下载 ${dlAvg.toFixed(1)} Mbps，抖动 ${fmt(intlJitterMax)} ms`)
      : dlAvg >= 5
      ? make('YouTube / Netflix 4K', 'warn', `下载 ${dlAvg.toFixed(1)} Mbps，4K 不稳，1080p 可看`)
      : make('YouTube / Netflix 4K', 'bad', `下载 ${dlAvg.toFixed(1)} Mbps 不够 4K`),

    // 跨境视频会议
    (() => {
      const meetingPing = Math.min(usMin, minMedian(eu));
      if (meetingPing <= 200 && intlJitterMax <= 50 && dlAvg >= 5)
        return make('跨境视频会议（Zoom/Meet/Teams）', 'ok', `延迟 ${fmt(meetingPing)} ms，抖动 ${fmt(intlJitterMax)} ms`);
      if (meetingPing <= 350)
        return make('跨境视频会议（Zoom/Meet/Teams）', 'warn', `延迟 ${fmt(meetingPing)} ms 偏高，可能卡顿`);
      return make('跨境视频会议（Zoom/Meet/Teams）', 'bad', `延迟 ${fmt(meetingPing)} ms 太高`);
    })(),

    // 外服游戏
    usMin <= 150
      ? make('外服游戏（Steam / Epic / PSN）', 'ok', `美西 ping ${fmt(usMin)} ms`)
      : usMin <= 250
      ? make('外服游戏（Steam / Epic / PSN）', 'warn', `美西 ping ${fmt(usMin)} ms，部分游戏可玩`)
      : make('外服游戏（Steam / Epic / PSN）', 'bad', `美西 ping ${fmt(usMin)} ms 太高`),

    // ChatGPT / Claude / Gemini
    usMin <= 300 && intlJitterMax <= 50
      ? make('ChatGPT / Claude / Gemini', 'ok', `美西 ping ${fmt(usMin)} ms，抖动稳定`)
      : usMin <= 500
      ? make('ChatGPT / Claude / Gemini', 'warn', `美西 ping ${fmt(usMin)} ms，对话偶有卡顿`)
      : make('ChatGPT / Claude / Gemini', 'bad', `美西 ping ${fmt(usMin)} ms，体验差`),

    // 跨境电商后台
    (() => {
      const ecMin = Math.min(usMin, minMedian(sea), minMedian(jp));
      if (ecMin <= 250 && dlAvg >= 5)
        return make('跨境电商后台（Shopify / Amazon Seller）', 'ok', `对应区域 ping ${fmt(ecMin)} ms`);
      if (ecMin <= 400)
        return make('跨境电商后台（Shopify / Amazon Seller）', 'warn', `延迟 ${fmt(ecMin)} ms 偏高`);
      return make('跨境电商后台（Shopify / Amazon Seller）', 'bad', `延迟 ${fmt(ecMin)} ms 太高`);
    })(),

    // 海外网页日常
    dlAvg >= 5 && intlAvg <= 300
      ? make('海外网页日常浏览', 'ok', `平均延迟 ${fmt(intlAvg)} ms`)
      : intlAvg <= 500
      ? make('海外网页日常浏览', 'warn', `平均延迟 ${fmt(intlAvg)} ms 偏高`)
      : make('海外网页日常浏览', 'bad', `平均延迟 ${fmt(intlAvg)} ms 太高`),
  ];
}
