const MAX_BODY_BYTES = 4096;
const MAX_TERM_LENGTH = 80;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 12;
const requestBuckets = new Map();
const CATEGORY_RULES = [
  ["AI Development Tools", /\b(ai|artificial intelligence|llm|agent|model|prompt|machine learning|antigravity|ollama|langchain)\b/i],
  ["Cloud", /\b(cloud|aws|azure|google cloud|gcp|serverless)\b/i],
  ["DevOps", /\b(devops|kubernetes|k8s|docker|terraform|ci cd)\b/i],
  ["Frontend", /\b(frontend|react|angular|vue|svelte|web ui)\b/i],
  ["Backend", /\b(backend|spring|django|flask|fastapi|node js|database|api)\b/i],
  ["Languages", /\b(programming language|java|python|rust|golang|typescript|javascript)\b/i],
  ["Security", /\b(security|vulnerability|identity|cryptography)\b/i],
  ["Data", /\b(data|analytics|kafka|postgres|redis|warehouse)\b/i],
];

function jsonResponse(body, status, headers) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

function classifyTechnology(name, description) {
  const text = `${name} ${description || ""}`;
  const match = CATEGORY_RULES.find(([, pattern]) => pattern.test(text));
  return match ? match[0] : "Unclassified";
}

function rateLimited(ip, now) {
  const current = requestBuckets.get(ip);
  if (!current || now - current.startedAt >= RATE_WINDOW_MS) {
    requestBuckets.set(ip, { startedAt: now, count: 1 });
    if (requestBuckets.size > 1000) {
      for (const [key, bucket] of requestBuckets) {
        if (now - bucket.startedAt >= RATE_WINDOW_MS) requestBuckets.delete(key);
      }
    }
    return false;
  }
  current.count += 1;
  return current.count > RATE_LIMIT;
}

async function readLimitedBody(request) {
  const declaredLength = Number(request.headers.get("Content-Length") || 0);
  if (declaredLength > MAX_BODY_BYTES) throw new Error("body_too_large");
  if (!request.body) throw new Error("invalid_json");
  const reader = request.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error("body_too_large");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return JSON.parse(new TextDecoder().decode(body));
  } catch (error) {
    throw new Error("invalid_json");
  }
}

async function readLimitedResponse(response, maxBytes) {
  const declaredLength = Number(response.headers.get("Content-Length") || 0);
  if (declaredLength > maxBytes || !response.body) throw new Error("invalid_upstream");
  const reader = response.body.getReader();
  const chunks = [];
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel();
      throw new Error("invalid_upstream");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

async function discover(term, env) {
  const apiUrl = new URL("https://api.github.com/search/repositories");
  apiUrl.searchParams.set("q", `${term} in:name,description`);
  apiUrl.searchParams.set("sort", "stars");
  apiUrl.searchParams.set("order", "desc");
  apiUrl.searchParams.set("per_page", "5");

  const response = await fetch(apiUrl.toString(), {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "TechBite-Technology-Discovery/1.0",
    },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(response.status === 403 || response.status === 429 ? "quota" : "upstream");
  let payload;
  try {
    payload = JSON.parse(await readLimitedResponse(response, 256 * 1024));
  } catch (error) {
    throw new Error("invalid_upstream");
  }
  if (!payload || !Array.isArray(payload.items)) throw new Error("invalid_upstream");

  const repositories = payload.items.filter((item) =>
    item &&
    typeof item.full_name === "string" &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(item.full_name) &&
    typeof item.html_url === "string" &&
    item.html_url === `https://github.com/${item.full_name}` &&
    (item.description === null || typeof item.description === "string")
  ).slice(0, 5);
  const descriptions = repositories.map((item) => item.description).filter(Boolean);
  const description = descriptions[0] || "";
  const keywords = Array.from(new Set(
    `${term} ${description}`.toLowerCase().match(/[a-z][a-z0-9+#.-]{2,}/g) || []
  )).slice(0, 12);

  let category = classifyTechnology(term, description);
  let classificationStatus = "Keyword classification; unverified";
  if (env.GEMINI_API_KEY) {
    try {
      const classification = await classifyWithGemini(term, description, env.GEMINI_API_KEY);
      if (classification) {
        category = classification.category;
        classificationStatus = "Gemini suggestion; not verified";
      } else {
        classificationStatus = "Gemini unavailable; keyword classification used";
      }
    } catch (error) {
      classificationStatus = "Gemini unavailable; keyword classification used";
    }
  }

  return {
    status: "suggestion",
    technology: term,
    vendor: "Not verified",
    description,
    category,
    keywords,
    verificationStatus: "GitHub result; vendor ownership unverified",
    classificationStatus,
    discoveredAt: new Date().toISOString(),
    sources: repositories.map((item) => ({
      url: item.html_url,
      type: "GitHub repository",
      verificationStatus: "GitHub repository exists; vendor ownership unverified",
      verified: false,
    })),
  };
}

async function classifyWithGemini(term, description, apiKey) {
  const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      contents: [{
        parts: [{
          text: `Classify this technology using only the supplied evidence. Do not infer the vendor. Return JSON with category from AI Development Tools, Cloud, DevOps, Frontend, Backend, Languages, Security, Data, Unclassified. Technology: ${term}. Public repository description: ${description}`,
        }],
      }],
      generationConfig: { responseMimeType: "application/json" },
    }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return null;
  const result = JSON.parse(await readLimitedResponse(response, 64 * 1024));
  const text = result?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (typeof text !== "string") return null;
  try {
    const parsed = JSON.parse(text);
    const categories = new Set(CATEGORY_RULES.map(([category]) => category).concat("Unclassified"));
    if (!categories.has(parsed.category)) return null;
    return { category: parsed.category };
  } catch (error) {
    return null;
  }
}

export default {
  async fetch(request, env) {
    const configuredOrigin = env.ALLOWED_ORIGIN;
    const origin = request.headers.get("Origin");
    if (!configuredOrigin || !origin || origin !== configuredOrigin) {
      return jsonResponse({ error: "origin_not_allowed" }, 403, { Vary: "Origin" });
    }
    const headers = corsHeaders(configuredOrigin);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST" || new URL(request.url).pathname !== "/discover") {
      return jsonResponse({ error: "not_found" }, 404, headers);
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (rateLimited(ip, Date.now())) {
      return jsonResponse({ error: "rate_limited" }, 429, headers);
    }
    let body;
    try {
      body = await readLimitedBody(request);
    } catch (error) {
      const tooLarge = error.message === "body_too_large";
      return jsonResponse({ error: tooLarge ? "body_too_large" : "invalid_json" }, tooLarge ? 413 : 400, headers);
    }
    const technology = typeof body?.technology === "string" ? body.technology.normalize("NFKC").trim() : "";
    if (
      !technology ||
      technology.length > MAX_TERM_LENGTH ||
      /[\u0000-\u001f]/.test(technology) ||
      /^https?:\/\//i.test(technology)
    ) {
      return jsonResponse({ error: "invalid_technology" }, 400, headers);
    }

    try {
      return jsonResponse(await discover(technology, env), 200, headers);
    } catch (error) {
      const quota = error.message === "quota";
      const invalid = error.message === "invalid_upstream";
      return jsonResponse(
        { error: quota ? "discovery_quota_exhausted" : invalid ? "invalid_discovery_response" : "discovery_unavailable" },
        quota ? 503 : 502,
        headers
      );
    }
  },
};

export { classifyTechnology, readLimitedBody };
