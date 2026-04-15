const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, "public");

const PHONE_REGEX =
  /(?:\+?\d{1,3}[\s\-().]*)?(?:\(?\d{2,4}\)?[\s\-().]*){2,4}\d{3,4}/g;
const EMAIL_REGEX =
  /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function sendFile(res, filePath) {
  fs.readFile(filePath, (err, content) => {
    if (err) {
      sendJson(res, 404, { error: "File not found" });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType =
      {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml"
      }[ext] || "text/plain; charset=utf-8";

    res.writeHead(200, { "Content-Type": contentType });
    res.end(content);
  });
}

function stripTags(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtml(value) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function unwrapDuckDuckGoUrl(rawUrl) {
  const normalized = rawUrl.startsWith("//") ? `https:${rawUrl}` : rawUrl;

  try {
    const parsed = new URL(normalized);
    const target = parsed.searchParams.get("uddg");
    return target ? decodeURIComponent(target) : normalized;
  } catch {
    return normalized;
  }
}

function normalizePhone(phone) {
  const cleaned = phone.replace(/[^\d+]/g, "");
  if (cleaned.replace(/\D/g, "").length < 7) {
    return null;
  }
  return cleaned;
}

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function scoreEmail(email, companyName) {
  const lower = email.toLowerCase();
  const companyParts = companyName.toLowerCase().split(/\s+/).filter(Boolean);
  let score = 0;

  if (!/(png|jpg|jpeg|gif|webp|svg)$/.test(lower)) score += 2;
  if (!/(example|test|sample)/.test(lower)) score += 2;
  if (/(info|contact|support|sales|hello|admin)/.test(lower)) score += 2;
  if (companyParts.some((part) => lower.includes(part))) score += 3;

  return score;
}

function scorePhone(phone) {
  const digits = phone.replace(/\D/g, "").length;
  if (digits < 7) return 0;
  if (digits >= 10) return 3;
  return 1;
}

function getLikelyWebsite(rawUrl, companyName) {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./, "");
    const companyParts = companyName.toLowerCase().split(/\s+/).filter(Boolean);

    if (/(linkedin|facebook|instagram|x\.com|twitter|youtube|yelp|crunchbase)/.test(host)) {
      return null;
    }

    let score = companyParts.some((part) => host.toLowerCase().includes(part))
      ? 3
      : 1;

    if (host.split(".").length <= 2) score += 2;
    if (/^(www\.)?/.test(parsed.hostname)) score += 1;

    return { url: `${parsed.protocol}//${parsed.host}`, score };
  } catch {
    return null;
  }
}

function extractLinksFromDuckDuckGo(html) {
  const matches = [...html.matchAll(/<a\b([^>]*)class="[^"]*result__a[^"]*"([^>]*)>([\s\S]*?)<\/a>/gi)];
  return matches
    .map((match) => {
      const attributes = `${match[1]} ${match[2]}`;
      const hrefMatch = attributes.match(/\bhref="([^"]+)"/i);
      return {
        url: hrefMatch ? unwrapDuckDuckGoUrl(decodeHtml(hrefMatch[1])) : "",
        title: stripTags(match[3])
      };
    })
    .filter((item) => item.url.startsWith("http"));
}

async function fetchText(url) {
  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 Contact Finder Demo"
    }
  });

  if (!response.ok) {
    throw new Error(`Request failed: ${response.status}`);
  }

  return response.text();
}

async function searchCompany(companyName) {
  const query = `${companyName} official website contact email phone`;
  const searchUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const searchHtml = await fetchText(searchUrl);
  const results = extractLinksFromDuckDuckGo(searchHtml).slice(0, 6);

  const pageSummaries = [];
  const websiteCandidates = [];
  const emailCandidates = [];
  const phoneCandidates = [];

  for (const result of results) {
    const website = getLikelyWebsite(result.url, companyName);
    if (website) {
      websiteCandidates.push(website);
    }

    try {
      const html = await fetchText(result.url);
      const text = stripTags(html);
      const emails = unique([...text.matchAll(EMAIL_REGEX)].map((match) => match[0]));
      const phones = unique(
        [...text.matchAll(PHONE_REGEX)]
          .map((match) => normalizePhone(match[0]))
      );

      emails.forEach((email) => {
        emailCandidates.push({ value: email, score: scoreEmail(email, companyName) });
      });

      phones.forEach((phone) => {
        phoneCandidates.push({ value: phone, score: scorePhone(phone) });
      });

      pageSummaries.push({
        title: result.title,
        url: result.url,
        emails: emails.slice(0, 3),
        phones: phones.slice(0, 3)
      });
    } catch {
      pageSummaries.push({
        title: result.title,
        url: result.url,
        emails: [],
        phones: []
      });
    }
  }

  const bestWebsite = websiteCandidates.sort((a, b) => b.score - a.score)[0]?.url || null;
  const bestEmail = emailCandidates.sort((a, b) => b.score - a.score)[0]?.value || null;
  const bestPhone = phoneCandidates.sort((a, b) => b.score - a.score)[0]?.value || null;

  return {
    companyName,
    website: bestWebsite,
    email: bestEmail,
    phone: bestPhone,
    sources: pageSummaries
  };
}

async function requestListener(req, res) {
  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === "GET" && parsedUrl.pathname === "/api/search") {
    const company = parsedUrl.searchParams.get("company")?.trim();

    if (!company) {
      sendJson(res, 400, { error: "Please provide a company name." });
      return;
    }

    try {
      const result = await searchCompany(company);
      sendJson(res, 200, result);
    } catch (error) {
      sendJson(res, 500, {
        error: "Unable to search right now. Please try again.",
        details: error.message
      });
    }
    return;
  }

  let filePath = path.join(
    PUBLIC_DIR,
    parsedUrl.pathname === "/" ? "index.html" : parsedUrl.pathname
  );

  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, 403, { error: "Forbidden" });
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (!err && stats.isDirectory()) {
      filePath = path.join(filePath, "index.html");
    }
    sendFile(res, filePath);
  });
}

const server = http.createServer(requestListener);

module.exports = requestListener;

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}
