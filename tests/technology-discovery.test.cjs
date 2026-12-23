const test = require("node:test");
const assert = require("node:assert/strict");
const discovery = require("../scripts/technology-discovery.js");

const APPROVED_AT = "2026-12-23T12:00:00.000Z";
const SOURCE = {
  url: "https://github.com/google/antigravity",
  type: "GitHub repository",
  verificationStatus: "GitHub repository exists; vendor ownership unverified",
};

function candidate(name, sources = [SOURCE]) {
  return {
    technology: name,
    vendor: "Not verified",
    description: "An AI development tool.",
    category: "AI Development Tools",
    keywords: ["AI", "development"],
    sources: sources.map((source) => ({ ...source, selected: true })),
  };
}

test("recognizes built-in technologies and matching news", () => {
  const result = discovery.search(" Spring AI ", {
    builtins: [{ k: "spring", name: "Spring" }],
    articles: [{ title: "Spring AI 2.1 release", summary: "Agent changes", source: "Spring Blog", category: "Spring" }],
  });
  assert.equal(result.technologies[0].k, "spring");
  assert.equal(result.articles.length, 1);
});

test("normalizes names and prevents case/punctuation duplicate registrations", () => {
  assert.equal(discovery.normalizeName("Google  Antigravity"), "google antigravity");
  assert.equal(discovery.isDuplicate("spring-ai", [{ name: "Spring AI" }]), true);
  assert.equal(discovery.isDuplicate("LangChain", [{ name: "Spring AI" }]), false);
});

test("classifies examples and leaves unknown terms unclassified", () => {
  assert.equal(discovery.classifyTechnology("Google Antigravity"), "AI Development Tools");
  assert.equal(discovery.classifyTechnology("Kubernetes"), "DevOps");
  assert.equal(discovery.classifyTechnology("QwertyThing"), "Unclassified");
});

test("only accepts public HTTPS source URLs", () => {
  assert.equal(
    discovery.validateSourceUrl("https://github.com/google/antigravity#readme"),
    "https://github.com/google/antigravity"
  );
  for (const url of [
    "javascript:alert(1)",
    "http://example.com/feed.xml",
    "https://user:pass@example.com/feed.xml",
    "https://localhost/feed.xml",
    "https://127.0.0.1/feed.xml",
    "https://example.local/feed.xml",
    "https://example.test/feed.xml",
    "https://example.com/feed.xml?api_key=secret",
  ]) {
    assert.throws(() => discovery.validateSourceUrl(url));
  }
});

test("approval persists selected sources and rejection leaves no registration", () => {
  const unselected = { ...SOURCE, url: "https://github.com/google/other" };
  const approved = discovery.approveCandidate(
    candidate("Google Antigravity", [SOURCE, unselected]),
    [SOURCE.url],
    [],
    APPROVED_AT
  );
  assert.equal(approved.name, "Google Antigravity");
  assert.equal(approved.sources.length, 1);
  assert.equal(approved.sources[0].approvedAt, APPROVED_AT);
  assert.throws(() => discovery.approveCandidate(candidate("Rejected"), [], [], APPROVED_AT), /Select at least one source/);
  assert.throws(() => discovery.approveCandidate(candidate("Spring"), [SOURCE.url], [{ name: "Spring" }], APPROVED_AT), /already built in/);
});

test("approved configuration survives a JSON reload and round-trips", () => {
  const technology = discovery.approveCandidate(candidate("Ollama"), [SOURCE.url], [], APPROVED_AT);
  const serialized = JSON.stringify(discovery.makeConfig([technology]));
  const loaded = discovery.validateConfig(JSON.parse(serialized));
  assert.equal(loaded.technologies[0].name, "Ollama");
  assert.equal(loaded.technologies[0].sources[0].url, SOURCE.url);
});

test("rejects malformed or duplicate imported configuration atomically", () => {
  const technology = discovery.approveCandidate(candidate("LangChain"), [SOURCE.url], [], APPROVED_AT);
  assert.throws(() => discovery.validateConfig({ schemaVersion: 9, technologies: [technology] }));
  assert.throws(() => discovery.normalizeImportedConfig({ schemaVersion: 1, technologies: [technology, technology] }, []));
  assert.throws(() => discovery.normalizeImportedConfig({ schemaVersion: 1, technologies: [technology] }, [{ name: "LangChain" }]));
  assert.throws(() => discovery.validateConfig({
    schemaVersion: 1,
    technologies: [{ ...technology, sources: [{ ...technology.sources[0], url: "javascript:alert(1)" }] }],
  }));
});

test("rejects malformed discovery API responses and invalid source URLs", () => {
  assert.throws(() => discovery.validateDiscoveryResponse({ status: "suggestion", technology: "x", sources: "bad" }));
  assert.throws(() => discovery.validateDiscoveryResponse({
    status: "suggestion",
    technology: "Example",
    vendor: "Unknown",
    description: "",
    category: "Other",
    sources: [{ ...SOURCE, url: "https://localhost/feed" }],
  }));
  const safe = discovery.validateDiscoveryResponse({
    status: "suggestion",
    technology: "Example AI",
    vendor: "Not verified",
    description: "An AI tool",
    category: "AI Development Tools",
    discoveredAt: "2026-12-23T12:00:00Z",
    sources: [SOURCE],
  });
  assert.equal(safe.sources[0].verified, false);
});

test("offline/manual discovery remains available and empty local search is clear", () => {
  const result = discovery.search("DefinitelyNotKnown", { builtins: [], approved: [], articles: [] });
  assert.equal(result.empty, true);
});
