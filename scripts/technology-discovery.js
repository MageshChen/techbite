(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.TechDiscovery = api;
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";

  const SCHEMA_VERSION = 1;
  const MAX_TECHNOLOGIES = 50;
  const MAX_SOURCES = 20;
  const ALLOWED_SOURCE_TYPES = new Set([
    "Official product website",
    "Official announcements",
    "Official documentation",
    "RSS/Atom feed",
    "GitHub releases",
    "GitHub repository",
    "Other official source",
  ]);
  const VERIFICATION_LABELS = new Set([
    "GitHub repository exists; vendor ownership unverified",
    "User supplied; unverified",
    "User approved; source ownership not independently verified",
  ]);
  const PRIVATE_HOSTS = new Set(["localhost", "localhost.localdomain"]);

  function normalizeName(value) {
    return String(value || "")
      .normalize("NFKC")
      .toLocaleLowerCase("en-US")
      .replace(/&/g, " and ")
      .replace(/[^a-z0-9]+/g, " ")
      .trim()
      .replace(/\s+/g, " ");
  }

  function technologyKey(name) {
    const slug = normalizeName(name).replace(/\s+/g, "-").slice(0, 60);
    if (!slug || !/^[a-z0-9]/.test(slug)) throw new Error("Enter a technology name.");
    return "c-" + slug;
  }

  function classifyTechnology(name, description, keywords) {
    const text = normalizeName(
      [name, description, ...(Array.isArray(keywords) ? keywords : [])].join(" ")
    );
    const categories = [
      ["AI Development Tools", /\b(ai|artificial intelligence|llm|agent|model|prompt|machine learning|antigravity|ollama|langchain)\b/],
      ["Cloud", /\b(cloud|aws|azure|google cloud|gcp|serverless)\b/],
      ["DevOps", /\b(devops|kubernetes|k8s|docker|terraform|ci cd|continuous delivery)\b/],
      ["Frontend", /\b(frontend|react|angular|vue|svelte|web ui)\b/],
      ["Backend", /\b(backend|spring|django|flask|fastapi|node js|database|api)\b/],
      ["Languages", /\b(programming language|java|python|rust|golang|typescript|javascript)\b/],
      ["Security", /\b(security|vulnerability|identity|cryptography)\b/],
      ["Data", /\b(data|analytics|kafka|postgres|redis|warehouse)\b/],
    ];
    const match = categories.find((entry) => entry[1].test(text));
    return match ? match[0] : "Unclassified";
  }

  function validateSourceUrl(value) {
    if (typeof value !== "string" || value.length > 2048 || value.trim() !== value) {
      throw new Error("Source URL must be a valid HTTPS URL.");
    }
    let url;
    try {
      url = new URL(value);
    } catch (error) {
      throw new Error("Source URL must be a valid HTTPS URL.");
    }
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    if (
      url.protocol !== "https:" ||
      !host ||
      url.username ||
      url.password ||
      url.port ||
      PRIVATE_HOSTS.has(host) ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".test") ||
      host.endsWith(".example") ||
      host.endsWith(".invalid") ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) ||
      host.includes(":")
    ) {
      throw new Error("Only public HTTPS source URLs are allowed.");
    }
    if (Array.from(url.searchParams.keys()).some((key) => /^(api[_-]?key|access[_-]?token|token|secret|password)$/i.test(key))) {
      throw new Error("Source URLs must not contain credentials.");
    }
    url.hash = "";
    return url.toString();
  }

  function validateSource(source) {
    if (!source || typeof source !== "object" || Array.isArray(source)) {
      throw new Error("Each source must be an object.");
    }
    if (!ALLOWED_SOURCE_TYPES.has(source.type)) throw new Error("Unsupported source type.");
    const url = validateSourceUrl(source.url);
    if (source.type === "GitHub releases") {
      const parsed = new URL(url);
      if (
        parsed.hostname !== "api.github.com" ||
        !/^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/releases$/.test(parsed.pathname)
      ) {
        throw new Error("GitHub release tracking requires the official GitHub Releases API endpoint.");
      }
    }
    const status = VERIFICATION_LABELS.has(source.verificationStatus)
      ? source.verificationStatus
      : "User approved; source ownership not independently verified";
    const approvedAt = normalizeTimestamp(source.approvedAt, "Source approval timestamp", true);
    return { url, type: source.type, verificationStatus: status, approvedAt };
  }

  function normalizeTimestamp(value, label, optional) {
    if (value === undefined || value === null || value === "") {
      if (optional) return "";
      throw new Error(label + " is required.");
    }
    if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
      throw new Error(label + " is invalid.");
    }
    return new Date(value).toISOString();
  }

  function validateTechnology(technology) {
    if (!technology || typeof technology !== "object" || Array.isArray(technology)) {
      throw new Error("Each technology must be an object.");
    }
    const name = typeof technology.name === "string" ? technology.name.trim() : "";
    if (!name || name.length > 80 || /[\u0000-\u001f]/.test(name)) {
      throw new Error("Technology name must be between 1 and 80 characters.");
    }
    const sources = technology.sources;
    if (!Array.isArray(sources) || !sources.length || sources.length > MAX_SOURCES) {
      throw new Error("A technology must have 1–20 approved sources.");
    }
    const normalizedSources = sources.map(validateSource);
    if (normalizedSources.some((source) => !source.approvedAt)) {
      throw new Error("Every source must include an approval timestamp.");
    }
    if (new Set(normalizedSources.map((source) => source.url)).size !== normalizedSources.length) {
      throw new Error("Duplicate source URLs are not allowed.");
    }
    const keywords = Array.isArray(technology.keywords)
      ? technology.keywords.filter((item) => typeof item === "string").slice(0, 20).map((item) => item.slice(0, 50))
      : [];
    const category = typeof technology.category === "string" && technology.category.trim()
      ? technology.category.trim().slice(0, 60)
      : classifyTechnology(name, technology.description, keywords);
    return {
      name,
      vendor: typeof technology.vendor === "string" ? technology.vendor.trim().slice(0, 80) : "Not verified",
      description: typeof technology.description === "string" ? technology.description.trim().slice(0, 500) : "",
      category,
      keywords,
      approvedAt: normalizeTimestamp(technology.approvedAt, "Technology approval timestamp", false),
      sources: normalizedSources,
    };
  }

  function validateConfig(config) {
    if (
      !config ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      config.schemaVersion !== SCHEMA_VERSION ||
      !Array.isArray(config.technologies) ||
      config.technologies.length > MAX_TECHNOLOGIES
    ) {
      throw new Error("Unsupported or invalid technology configuration.");
    }
    const technologies = config.technologies.map(validateTechnology);
    const names = technologies.map((technology) => normalizeName(technology.name));
    if (new Set(names).size !== names.length) throw new Error("Duplicate technologies are not allowed.");
    return { schemaVersion: SCHEMA_VERSION, technologies };
  }

  function makeConfig(technologies) {
    return validateConfig({ schemaVersion: SCHEMA_VERSION, technologies });
  }

  function approveCandidate(candidate, selectedUrls, existing, approvedAt) {
    if (!candidate || typeof candidate.technology !== "string") {
      throw new Error("Candidate is invalid.");
    }
    if (isDuplicate(candidate.technology, existing)) {
      throw new Error("Technology is already built in or tracked.");
    }
    const selected = new Set(selectedUrls || []);
    const timestamp = normalizeTimestamp(approvedAt, "Approval timestamp", false);
    const sources = (candidate.sources || [])
      .filter((source) => selected.has(source.url))
      .map((source) => ({
        ...validateSource(source),
        approvedAt: timestamp,
      }));
    if (!sources.length) throw new Error("Select at least one source.");
    return validateTechnology({
      name: candidate.technology,
      vendor: candidate.vendor,
      description: candidate.description,
      category: candidate.category,
      keywords: candidate.keywords,
      approvedAt: timestamp,
      sources,
    });
  }

  function search(query, data) {
    const normalized = normalizeName(query);
    const input = data || {};
    if (!normalized) return { technologies: [], articles: [], empty: true };
    const technologies = (input.builtins || []).concat(input.approved || []);
    const matchedTechnologies = technologies.filter((technology) => {
      const name = normalizeName(technology.name || technology.n);
      return name && (name.includes(normalized) || normalized.includes(name));
    });
    const matchedArticles = (input.articles || []).filter((article) => {
      const text = normalizeName([
        article.title,
        article.summary,
        article.category,
        article.source,
        ...(article.keywords || []),
      ].join(" "));
      return text.includes(normalized);
    });
    return {
      technologies: matchedTechnologies,
      articles: matchedArticles.slice(0, 12),
      empty: !matchedTechnologies.length && !matchedArticles.length,
    };
  }

  function isDuplicate(name, existing) {
    const normalized = normalizeName(name);
    return !!normalized && (existing || []).some((technology) =>
      normalizeName(technology.name || technology.n) === normalized
    );
  }

  function validateDiscoveryResponse(value) {
    if (!value || typeof value !== "object" || Array.isArray(value) || value.status !== "suggestion") {
      throw new Error("Discovery response is invalid.");
    }
    if (
      typeof value.technology !== "string" ||
      !value.technology.trim() ||
      value.technology.length > 80 ||
      !Array.isArray(value.sources) ||
      value.sources.length > MAX_SOURCES
    ) {
      throw new Error("Discovery response is incomplete.");
    }
    const categories = new Set([
      "AI Development Tools", "Cloud", "DevOps", "Frontend", "Backend",
      "Languages", "Security", "Data", "Unclassified",
    ]);
    if (typeof value.category !== "string" || !categories.has(value.category)) {
      throw new Error("Discovery response has an invalid category.");
    }
    const discoveredAt = normalizeTimestamp(value.discoveredAt, "Discovery timestamp", false);
    return {
      technology: value.technology.trim(),
      vendor: typeof value.vendor === "string" ? value.vendor.slice(0, 80) : "Not verified",
      description: typeof value.description === "string" ? value.description.slice(0, 500) : "",
      category: value.category,
      classificationStatus: typeof value.classificationStatus === "string"
        ? value.classificationStatus.slice(0, 100)
        : "Keyword classification; unverified",
      keywords: Array.isArray(value.keywords) ? value.keywords.filter((item) => typeof item === "string").slice(0, 20) : [],
      verificationStatus: "GitHub result; vendor ownership unverified",
      discoveredAt,
      sources: value.sources.map((source) => ({
        ...validateSource(source),
        verificationStatus: "GitHub repository exists; vendor ownership unverified",
        verified: false,
        selected: false,
      })),
    };
  }

  function normalizeImportedConfig(value, builtins) {
    const config = validateConfig(value);
    const names = new Set((builtins || []).map((technology) => normalizeName(technology.name || technology.n)));
    if (config.technologies.some((technology) => names.has(normalizeName(technology.name)))) {
      throw new Error("Configuration includes a built-in technology.");
    }
    return config;
  }

  return {
    SCHEMA_VERSION,
    ALLOWED_SOURCE_TYPES: Array.from(ALLOWED_SOURCE_TYPES),
    normalizeName,
    technologyKey,
    classifyTechnology,
    validateSourceUrl,
    validateTechnology,
    validateConfig,
    makeConfig,
    approveCandidate,
    search,
    isDuplicate,
    validateDiscoveryResponse,
    normalizeImportedConfig,
  };
});
