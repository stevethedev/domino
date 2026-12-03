import { describe, expect, it } from "vitest";
import { limitsSchema, siteSchema, validateSite } from "../schema";
import { DEFAULT_LIMITS, type SiteConfig } from "../types";

const site = (secretRef: string): unknown => ({
  id: "acme",
  label: "Acme",
  baseUrl: "https://acme.atlassian.net",
  auth: { type: "apiToken", email: "bot@acme.example", secretRef },
  color: "#7c3aed",
  enabled: true,
});

describe("siteSchema", () => {
  it("accepts a token reference", () => {
    expect(siteSchema.safeParse(site("DOMINO_ACME_TOKEN")).success).toBe(true);
  });

  it("rejects the name the app keeps its cache key under", () => {
    const res = siteSchema.safeParse(site("DOMINO_CACHE_KEY"));
    expect(res.success).toBe(false);
    expect(res.error?.issues[0]?.message).toMatch(/reserved/);
  });
});

describe("siteSchema site kinds", () => {
  const gh = (extra: Record<string, unknown> = {}): unknown => ({
    id: "gh",
    kind: "github",
    label: "GitHub",
    baseUrl: "https://github.com",
    auth: { type: "githubToken", secretRef: "DOMINO_GITHUB_TOKEN" },
    color: "#24292f",
    enabled: true,
    ...extra,
  });

  it("accepts a GitHub site with a GitHub token", () => {
    expect(siteSchema.safeParse(gh()).success).toBe(true);
  });

  it("puts a kind and sign-in mismatch on the sign-in field", () => {
    const wrongAuth = siteSchema.safeParse(gh({ auth: { type: "oauth3lo" } }));
    expect(wrongAuth.error?.issues).toMatchObject([{ path: ["auth", "type"], message: "A GitHub site needs a GitHub token" }]);
    const jiraWithGitHubToken = siteSchema.safeParse(gh({ kind: undefined }));
    expect(jiraWithGitHubToken.error?.issues[0]?.message).toBe("GitHub tokens are for GitHub sites");
  });

  it("checks a GitHub token's reference like any other", () => {
    expect(siteSchema.safeParse(gh({ auth: { type: "githubToken", secretRef: "DOMINO_CACHE_KEY" } })).success).toBe(false);
  });
});

describe("validateSite with other sites on the same address", () => {
  const gh = (id: string, baseJql: string): SiteConfig => ({
    id,
    kind: "github",
    label: id,
    baseUrl: "https://github.com",
    auth: { type: "githubToken", secretRef: `DOMINO_${id.toUpperCase()}_TOKEN` },
    color: "#24292f",
    enabled: true,
    baseJql,
  });

  it("allows one address for several sites, one per segment", () => {
    expect(validateSite(gh("hedge", "org:hedge-lang"), [gh("work", "org:acme")])).toEqual({});
  });

  it("keeps every site on an address the same kind", () => {
    const jira: SiteConfig = { ...gh("jira", ""), kind: "jira", auth: { type: "oauth3lo" } };
    expect(validateSite(jira, [gh("work", "org:acme")]).baseUrl).toBe("A GitHub site already uses this URL");
  });
});

describe("limitsSchema", () => {
  it("fills in the defaults for whatever the file leaves out", () => {
    expect(limitsSchema.parse({})).toEqual(DEFAULT_LIMITS);
    expect(limitsSchema.parse({ maxTickets: 500 })).toEqual({ maxTickets: 500, maxOverviewTickets: 2000 });
  });

  it("rejects values outside the range the Rust core keeps them in", () => {
    expect(limitsSchema.safeParse({ maxTickets: 5 }).success).toBe(false);
    expect(limitsSchema.safeParse({ maxTickets: 2001 }).success).toBe(false);
    expect(limitsSchema.safeParse({ maxTickets: 300.5 }).success).toBe(false);
    expect(limitsSchema.safeParse({ maxOverviewTickets: 10_001 }).success).toBe(false);
  });

  it("puts an overview smaller than a load on the overview field", () => {
    const res = limitsSchema.safeParse({ maxTickets: 500, maxOverviewTickets: 400 });
    expect(res.error?.issues[0]?.path).toEqual(["maxOverviewTickets"]);
  });
});
