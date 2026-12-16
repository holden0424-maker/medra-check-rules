#!/usr/bin/env node
/**
 * MedRA-Check Daily MFDS / National Law Public Notice Checker
 * - Uses Node.js 18+ built-in `fetch` only (zero external npm packages).
 * - Safely queries public MFDS / National Law Information Center pages with strict timeout.
 * - RA Human-in-the-loop Guarantee:
 *     NEVER modifies or overwrites `mandatoryItems` or `exaggerationRules` automatically.
 *     Only updates `lastCheckedAt` (KST) and appends newly detected public notices to
 *     `recentNotices` & `changelog` for RA specialist review.
 * - On network/timeout/firewall failure, preserves existing feed data and exits with code 0.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const FEED_PATH = path.join(ROOT_DIR, 'rules-feed', 'rules-latest.json');

const FETCH_TIMEOUT_MS = 8000;
const MAX_RECENT_NOTICES = 15;
const MAX_CHANGELOG = 20;

const PUBLIC_SOURCES = [
  {
    name: '식품의약품안전처 (제·개정고시 등)',
    baseUrl: 'https://www.mfds.go.kr',
    url: 'https://www.mfds.go.kr/brd/m_211/list.do'
  },
  {
    name: '식품의약품안전처 (입법/행정예고)',
    baseUrl: 'https://www.mfds.go.kr',
    url: 'https://www.mfds.go.kr/brd/m_209/list.do'
  },
  {
    name: '국가법령정보센터 (의료기기법)',
    baseUrl: 'https://www.law.go.kr',
    url: 'https://www.law.go.kr/LSW/lsSc.do?menuId=1&subMenuId=15&query=%EC%9D%98%EB%A3%8C%EA%B8%B0%EA%B8%B0%EB%B2%95'
  }
];

const RELEVANT_KEYWORDS = [
  '의료기기',
  '표시·기재',
  '표시기재',
  '표준코드',
  'UDI',
  '품목별 등급',
  '기술문서',
  '임상시험',
  '체외진단의료기기',
  '디지털의료제품',
  '사이버보안',
  '생체재료'
];

function formatKstTimestamp(date = new Date()) {
  const kstMs = date.getTime() + 9 * 60 * 60 * 1000;
  const d = new Date(kstMs);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    fullStr: `${yyyy}-${mm}-${dd} ${hh}:${min} KST`
  };
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/\s+/g, ' ')
    .trim();
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' '));
}

function resolveUrl(href, baseUrl, fallbackUrl) {
  if (!href || href.startsWith('javascript:') || href === '#') return fallbackUrl;
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return fallbackUrl;
  }
}

function extractNoticesFromHtml(html, source, todayDateStr) {
  const found = [];
  if (!html || typeof html !== 'string') return found;

  const anchorRegex = /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let match;
  while ((match = anchorRegex.exec(html)) !== null) {
    const rawHref = match[1];
    const title = stripTags(match[2]);
    if (!title || title.length < 8 || title.length > 160) continue;

    const isRelevant = RELEVANT_KEYWORDS.some((kw) => title.includes(kw));
    if (!isRelevant) continue;

    // Look near the anchor for a YYYY-MM-DD or YYYY.MM.DD date
    const nearby = html.slice(Math.max(0, match.index - 200), Math.min(html.length, match.index + 400));
    const dateMatch = nearby.match(/(20\d{2})[-./](\d{2})[-./](\d{2})/);
    const noticeDate = dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : todayDateStr;

    found.push({
      title,
      date: noticeDate,
      source: source.name,
      url: resolveUrl(rawHref, source.baseUrl, source.url)
    });

    if (found.length >= 6) break;
  }

  return found;
}

async function fetchSourceSafely(source, todayDateStr) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(source.url, {
      method: 'GET',
      headers: {
        'User-Agent': 'MedRA-Check-Public-Notice-Monitor/1.0 (+https://github.com)',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'ko-KR,ko;q=0.9'
      },
      signal: controller.signal
    });

    if (!res.ok) {
      return { ok: false, notices: [], reason: `HTTP ${res.status}` };
    }

    const html = await res.text();
    const notices = extractNoticesFromHtml(html, source, todayDateStr);
    return { ok: true, notices, reason: '' };
  } catch (err) {
    const msg = err && err.name === 'AbortError' ? '요청 시간 초과' : (err && err.message ? err.message : String(err));
    return { ok: false, notices: [], reason: msg };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  if (!fs.existsSync(FEED_PATH)) {
    console.error(`[MedRA-Check] 피드 파일을 찾을 수 없습니다: ${FEED_PATH}`);
    process.exit(1);
  }

  const rawText = fs.readFileSync(FEED_PATH, 'utf8');
  const feed = JSON.parse(rawText);

  // Preserve immutable rule arrays (Human-in-the-loop safety guarantee)
  const originalMandatorySnapshot = JSON.stringify(feed.mandatoryItems || []);
  const originalExaggerationSnapshot = JSON.stringify(feed.exaggerationRules || []);

  const nowKst = formatKstTimestamp(new Date());
  feed.lastCheckedAt = nowKst.fullStr;
  if (!Array.isArray(feed.recentNotices)) feed.recentNotices = [];
  if (!Array.isArray(feed.changelog)) feed.changelog = [];

  const existingKeys = new Set(
    feed.recentNotices.map((n) => `${String(n.title || '').trim()}::${String(n.url || '').trim()}`)
  );
  const existingTitles = new Set(
    feed.recentNotices.map((n) => String(n.title || '').trim())
  );

  const newlyDetected = [];
  let succeededSources = 0;

  for (const source of PUBLIC_SOURCES) {
    const result = await fetchSourceSafely(source, nowKst.dateStr);
    if (!result.ok) {
      console.log(`[WARN] ${source.name} 조회 생략 (기존 데이터 유지): ${result.reason}`);
      continue;
    }
    succeededSources += 1;
    for (const notice of result.notices) {
      const key = `${notice.title}::${notice.url}`;
      if (!existingKeys.has(key) && !existingTitles.has(notice.title)) {
        existingKeys.add(key);
        existingTitles.add(notice.title);
        newlyDetected.push(notice);
      }
    }
  }

  if (newlyDetected.length > 0) {
    feed.recentNotices = [...newlyDetected, ...feed.recentNotices].slice(0, MAX_RECENT_NOTICES);
    const previewTitles = newlyDetected
      .slice(0, 2)
      .map((n) => n.title)
      .join(' / ');
    feed.changelog = [
      {
        version: feed.version,
        date: nowKst.dateStr,
        summary: `[자동 공지 감지 · RA 검토 대기] 신규 식약처/법령 공지 ${newlyDetected.length}건 감지: ${previewTitles}`
      },
      ...feed.changelog
    ].slice(0, MAX_CHANGELOG);
  }

  // Final safety assertion: never overwrite mandatoryItems or exaggerationRules
  if (
    JSON.stringify(feed.mandatoryItems || []) !== originalMandatorySnapshot ||
    JSON.stringify(feed.exaggerationRules || []) !== originalExaggerationSnapshot
  ) {
    throw new Error('안전 원칙 위반: 자동 스크립트가 심사 규칙을 변경할 수 없습니다.');
  }

  fs.writeFileSync(FEED_PATH, JSON.stringify(feed, null, 2) + '\n', 'utf8');

  console.log('======================================================');
  console.log(' MedRA-Check 식약처·법령 공개 공지 자동 점검 완료');
  console.log('======================================================');
  console.log(` - 최종 점검 시각 (KST): ${feed.lastCheckedAt}`);
  console.log(` - 조회 성공 출처: ${succeededSources} / ${PUBLIC_SOURCES.length}곳`);
  console.log(` - 신규 감지 공지: ${newlyDetected.length}건 (심사 규칙 자동 덮어쓰기 0건)`);
  console.log(` - 현재 피드 버전: ${feed.version} (기준일: ${feed.updatedAt})`);
}

main().catch((err) => {
  console.error('[MedRA-Check] 예기치 않은 오류(기존 피드 보존):', err && err.message ? err.message : err);
  process.exit(0);
});
