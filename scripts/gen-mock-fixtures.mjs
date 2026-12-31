// Generates fixtures/mock/*.json in the exact shape Jira REST v3 returns (and github.json in the
// shape of the GitHub GraphQL queries in src-tauri/src/github/queries/).
// Run: node scripts/gen-mock-fixtures.mjs
// Links are declared once here and written onto BOTH issues (outwardIssue on
// one side, inwardIssue on the other), just like Jira does.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const out = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "mock");

const LINK_TYPES = {
  Blocks: { id: "10000", name: "Blocks", inward: "is blocked by", outward: "blocks" },
  Relates: { id: "10003", name: "Relates", inward: "relates to", outward: "relates to" },
  Duplicate: { id: "10002", name: "Duplicate", inward: "is duplicated by", outward: "duplicates" },
  Cloners: { id: "10001", name: "Cloners", inward: "is cloned by", outward: "clones" },
};

const CATS = {
  todo: { id: 2, key: "new", name: "To Do", colorName: "blue-gray" },
  prog: { id: 4, key: "indeterminate", name: "In Progress", colorName: "yellow" },
  done: { id: 3, key: "done", name: "Done", colorName: "green" },
};
const STATUS = {
  Backlog: "todo",
  "To Do": "todo",
  "In Progress": "prog",
  "In Review": "prog",
  Done: "done",
  Closed: "done",
};

const SITES = {
  acme: "https://acme.atlassian.net",
  partner: "https://partner.atlassian.net",
};

// [key, type, status, summary, assignee|null, points|null, parent?]
const ISSUES = {
  acme: [
    ["CORE-1", "Epic", "In Progress", "Checkout v2", "Dana Whitfield", null],
    ["CORE-7", "Story", "In Progress", "Rate limiter for public API", "Priya Raman", 5],
    // Deliberately long, with an unbroken path: summaries like this must truncate, not overflow.
    [
      "CORE-8",
      "Task",
      "To Do",
      "Expose rate-limit headers (X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset) to clients via src/api/middleware/rateLimitHeadersMiddlewareForPartnerAndMobileSdkClients.ts so SDKs can back off before 429s",
      "Marcus Lee",
      2,
    ],
    ["CORE-10", "Story", "To Do", "Accept partner payment tokens in checkout", "Dana Whitfield", 8, "CORE-1"],
    ["CORE-11", "Story", "To Do", "Persist tokenized cards on the order", "Priya Raman", 5, "CORE-1"],
    // Sub-task: its parent is a story, so its epic (CORE-1) is found through CORE-11.
    ["CORE-16", "Sub-task", "In Progress", "Migrate card vault schema", "Priya Raman", null, "CORE-11"],
    ["CORE-12", "Task", "Done", "Audit logging for order writes", "Marcus Lee", 3],
    ["CORE-13", "Task", "Backlog", "Retention policy for audit logs", null, 2],
    ["CORE-14", "Bug", "Done", "Cart total rounds half-cents incorrectly", "Sofia Alvarez", 1],
    ["CORE-15", "Bug", "In Review", "Cart total rounding (mobile clone)", "Sofia Alvarez", 1],
    ["CORE-20", "Story", "In Progress", "Shared session store", "Jonas Berg", 5],
    ["CORE-21", "Story", "To Do", "Session handoff between web and partner widget", "Jonas Berg", 3],
    ["WEB-1", "Story", "To Do", "Checkout v2 order confirmation page", "Alex Kim", 3, "CORE-1"],
    ["WEB-2", "Story", "To Do", "Checkout v2 launch toggle", "Alex Kim", 2, "CORE-1"],
    ["WEB-3", "Bug", "To Do", "Safari: promo code field loses focus", null, 1],
    ["WEB-4", "Bug", "Closed", "Promo code input blurs on iOS Safari", "Alex Kim", 1],
    ["WEB-5", "Task", "To Do", "Update checkout copy for accessibility review", "Sofia Alvarez", 1],
    // Lives on acme but outside the default JQL (project OPS) -> ghost by default.
    ["OPS-3", "Task", "In Progress", "Provision PCI-scoped database cluster", "Riley Chen", 8],
  ],
  partner: [
    ["PAY-20", "Epic", "In Progress", "Tokenized payments for Acme", "Noor Haddad", null],
    ["PAY-1", "Story", "Done", "Tokenization service skeleton", "Noor Haddad", 3, "PAY-20"],
    ["PAY-2", "Story", "In Progress", "Token vault with HSM-backed keys", "Tomás Ortega", 8, "PAY-20"],
    ["PAY-3", "Story", "To Do", "Public token exchange endpoint", "Noor Haddad", 5, "PAY-20"],
    // Same key as acme's CORE-7 on purpose: identity must use uid, not key.
    ["CORE-7", "Task", "To Do", "Partner onboarding checklist", "Mei Tanaka", 2],
    ["PAY-4", "Task", "In Progress", "Fraud scoring integration", "Tomás Ortega", 5],
    ["PAY-5", "Task", "Done", "Sandbox credentials for Acme", "Mei Tanaka", 1],
    ["PAY-6", "Task", "To Do", "Rotate sandbox credentials quarterly", null, 1],
    ["PAY-7", "Bug", "To Do", "Webhook retries fire twice", "Tomás Ortega", 2],
    ["PAY-8", "Bug", "In Progress", "Duplicate webhook deliveries", "Mei Tanaka", 2],
    ["PAY-10", "Story", "In Review", "Partner widget reads shared session", "Noor Haddad", 3],
  ],
};

// The signed-in user on both mock sites (GET /rest/api/3/myself); the same Atlassian account.
const ME = "Jonas Berg";
// Reporters: each site's PM by default, plus issues "I" filed (some assigned to others,
// one on the other site) so "Reported by me" differs from "Assigned to me".
const DEFAULT_REPORTER = { acme: "Dana Whitfield", partner: "Noor Haddad" };
const REPORTED_BY = {
  acme: { "CORE-11": ME, "CORE-21": ME, "WEB-1": ME, "WEB-2": ME },
  partner: { "PAY-10": ME },
};
const user = (name) => ({ accountId: `acc-${name.toLowerCase().replace(/\W+/g, "-")}`, displayName: name, avatarUrls: {} });

// Native links: [site, linkId, type, outwardKey (source), inwardKey (target)]
// "A blocks B" => outward A, inward B. Link id 10001 is reused on both sites on
// purpose: dedup must key on siteId + linkId.
const LINKS = [
  // 5-deep blocking chain: PAY-1 -> PAY-2 -> PAY-3 =(remote)=> CORE-10 -> CORE-11 -> WEB-1
  ["partner", "10001", "Blocks", "PAY-1", "PAY-2"],
  ["partner", "10002", "Blocks", "PAY-2", "PAY-3"],
  ["acme", "10001", "Blocks", "CORE-10", "CORE-11"],
  ["acme", "10002", "Blocks", "CORE-11", "WEB-1"],
  // Redundant on purpose: CORE-10 -> CORE-11 -> WEB-1 already implies it ("Hide implied links").
  ["acme", "10090", "Blocks", "CORE-10", "WEB-1"],
  // WEB-2 has 4 blockers: CORE-11, CORE-8, OPS-3 (ghost), LEG-4 (remote ghost)
  ["acme", "10003", "Blocks", "CORE-11", "WEB-2"],
  ["acme", "10004", "Blocks", "CORE-8", "WEB-2"],
  ["acme", "10005", "Blocks", "OPS-3", "WEB-2"],
  ["acme", "10006", "Blocks", "CORE-7", "CORE-8"],
  // part of the cross-site cycle CORE-20 -> CORE-21 =(remote)=> PAY-10 =(remote)=> CORE-20
  ["acme", "10007", "Blocks", "CORE-20", "CORE-21"],
  ["acme", "10010", "Relates", "CORE-12", "CORE-13"],
  ["acme", "10011", "Cloners", "CORE-15", "CORE-14"],
  ["acme", "10012", "Duplicate", "WEB-3", "WEB-4"],
  ["acme", "10013", "Relates", "WEB-5", "WEB-1"],
  ["partner", "10003", "Relates", "CORE-7", "PAY-4"],
  ["partner", "10004", "Relates", "PAY-5", "PAY-6"],
  ["partner", "10005", "Duplicate", "PAY-7", "PAY-8"],
  // Gives PAY-10 a native blocks link, so issueLinkType-based filters keep it (and the cross-site cycle).
  ["partner", "10006", "Blocks", "PAY-10", "PAY-4"],
];

// Remote links: [site, fromKey, remoteId, relationship, url, title]
const REMOTE = [
  // Cross-site hop of the chain, recorded on BOTH sides (distinct remote ids).
  ["partner", "PAY-3", "20001", "blocks", `${SITES.acme}/browse/CORE-10`, "CORE-10"],
  ["acme", "CORE-10", "30001", "is blocked by", `${SITES.partner}/browse/PAY-3`, "PAY-3"],
  // A pull request on the configured GitHub site -> edge to acme/web#42.
  ["acme", "CORE-10", "30002", "mentioned in", "https://github.com/acme/web/pull/42", "PR #42"],
  // Cross-site cycle.
  ["acme", "CORE-21", "30003", "blocks", `${SITES.partner}/browse/PAY-10`, "PAY-10"],
  ["partner", "PAY-10", "20002", "blocks", `${SITES.acme}/browse/CORE-20`, "CORE-20"],
  // Configured but disabled site -> ghost.
  ["acme", "WEB-2", "30004", "is blocked by", "https://legacy.atlassian.net/browse/LEG-4", "LEG-4"],
  // Unconfigured Jira site -> ghost labelled with its host.
  ["partner", "PAY-4", "20003", "is blocked by", "https://other.atlassian.net/browse/EXT-9", "EXT-9"],
  // Unknown relationship to a configured site -> "relates to".
  ["partner", "CORE-7", "20004", "discussed with", `${SITES.acme}/browse/CORE-7`, "CORE-7"],
];

// Timeline data, in calendar days relative to the day the fixtures are generated (negative = past).
// start: moved to In Progress; review: moved to In Review; done: resolved; due: Jira due date.
const TIMES = {
  acme: {
    "CORE-1": { start: -26 },
    "CORE-7": { start: -4 },
    "CORE-10": { due: 4, created: -14 },
    "CORE-11": { created: -3 },
    "CORE-21": { created: -2 },
    "CORE-8": { created: -4 },
    "WEB-1": { due: 18, created: -20 },
    "WEB-2": { due: 21, created: -6 },
    "CORE-12": { start: -32, done: -27 },
    "CORE-14": { start: -14, done: -12 },
    "CORE-15": { start: -6, review: -2 }, // 1 point, in progress 4 working days: stuck
    "CORE-16": { start: -2 },
    "CORE-20": { start: -9 },
    "WEB-4": { start: -20, done: -18 },
    "OPS-3": { start: -5 },
  },
  partner: {
    "PAY-20": { start: -24 },
    "PAY-1": { start: -24, done: -19 },
    "PAY-2": { start: -26 }, // 8 points, in progress ~18 working days: stuck
    "PAY-3": { due: 6, created: -9 },
    "PAY-4": { start: -7 },
    "PAY-5": { start: -30, done: -29 },
    "PAY-8": { start: -3 },
    "PAY-10": { start: -8, review: -3 },
  },
};

// Releases (Jira fix versions): release dates in days relative to generation, like TIMES.
// Checkout 2.4 is close enough that its chain (blocked on partner work) is forecast to miss it.
const VERSIONS = {
  acme: {
    "checkout-2.4": { id: "30001", name: "Checkout 2.4", release: 12 },
    "checkout-2.5": { id: "30002", name: "Checkout 2.5", release: 40 },
    "platform-1.8": { id: "30003", name: "Platform 1.8", release: -12, released: true },
  },
  partner: {
    "sdk-3.0": { id: "40001", name: "Partner SDK 3.0", release: 16 },
  },
};
const FIX_VERSIONS = {
  acme: {
    "CORE-10": ["checkout-2.4"],
    "CORE-11": ["checkout-2.4"],
    "CORE-16": ["checkout-2.4"],
    "WEB-1": ["checkout-2.4"],
    "WEB-2": ["checkout-2.5"],
    "CORE-8": ["checkout-2.5"],
    "CORE-12": ["platform-1.8"],
    "CORE-14": ["platform-1.8"],
  },
  partner: { "PAY-2": ["sdk-3.0"], "PAY-3": ["sdk-3.0"], "PAY-4": ["sdk-3.0"] },
};

// Jira priorities in the site's order (GET /priority/search), as [id, stroke color, SVG path] for
// an inline icon, so the browser preview doesn't reach out to a Jira that doesn't exist.
const PRIORITIES = {
  Highest: ["1", "#d04437", "M3 8l5-5 5 5M3 13l5-5 5 5"],
  High: ["2", "#f15c75", "M3 10l5-5 5 5"],
  Medium: ["3", "#f79232", "M3 6h10M3 10h10"],
  Low: ["4", "#2a8735", "M3 6l5 5 5-5"],
  Lowest: ["5", "#55a557", "M3 3l5 5 5-5M3 8l5 5 5-5"],
};
// Each issue's priority; anything not listed is Medium. WEB-5 has none, as on projects that leave it unset.
const PRIORITY = {
  acme: {
    "CORE-7": "High",
    "CORE-10": "Highest",
    "CORE-11": "High",
    "CORE-13": "Low",
    "CORE-15": "High",
    "WEB-3": "Highest",
    "WEB-5": null,
    "OPS-3": "High",
  },
  partner: { "PAY-2": "Highest", "PAY-6": "Lowest", "PAY-7": "Low", "PAY-8": "High" },
};

const GENERATED_ON = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
const at = (offsetDays, hour = 15) => new Date(GENERATED_ON.getTime() + offsetDays * 86_400_000 + hour * 3_600_000);
const jiraDateTime = (d) => d.toISOString().replace("Z", "+0000");

const ISSUE_TYPES = {
  Epic: "10000",
  Story: "10001",
  Task: "10002",
  Bug: "10003",
  "Sub-task": "10004",
};
const HIERARCHY = { Epic: 1, "Sub-task": -1 };

function issueId(site, key) {
  const [proj, n] = key.split("-");
  const base = { acme: 100000, partner: 200000 }[site];
  return String(base + proj.charCodeAt(0) * 100 + Number(n));
}

function statusObj(name) {
  const cat = CATS[STATUS[name]];
  return { name, id: String(1000 + Object.keys(STATUS).indexOf(name)), statusCategory: cat };
}

function priorityDef(site, name) {
  const [id, color, path] = PRIORITIES[name];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  return {
    self: `${SITES[site]}/rest/api/3/priority/${id}`,
    iconUrl: `data:image/svg+xml,${encodeURIComponent(svg)}`,
    name,
    id,
  };
}

function priorityObj(site, key) {
  const name = PRIORITY[site][key] === undefined ? "Medium" : PRIORITY[site][key];
  return name ? priorityDef(site, name) : null;
}

function issueTypeObj(name) {
  return { id: ISSUE_TYPES[name], name, subtask: name === "Sub-task", hierarchyLevel: HIERARCHY[name] ?? 0 };
}

function versionObj(site, v) {
  return {
    self: `${SITES[site]}/rest/api/3/version/${v.id}`,
    id: v.id,
    description: "",
    name: v.name,
    archived: false,
    released: v.released === true,
    releaseDate: at(v.release).toISOString().slice(0, 10),
  };
}

function linkedIssueRef(site, row) {
  const [key, type, status, summary] = row;
  return {
    id: issueId(site, key),
    key,
    self: `${SITES[site]}/rest/api/3/issue/${issueId(site, key)}`,
    fields: { summary, status: statusObj(status), priority: priorityObj(site, key), issuetype: issueTypeObj(type) },
  };
}

function build(site) {
  const rows = new Map(ISSUES[site].map((r) => [r[0], r]));
  const issues = ISSUES[site].map((row) => {
    const [key, type, status, summary, assignee, points, parent] = row;
    return {
      id: issueId(site, key),
      key,
      self: `${SITES[site]}/rest/api/3/issue/${issueId(site, key)}`,
      fields: {
        summary,
        issuetype: issueTypeObj(type),
        status: statusObj(status),
        priority: priorityObj(site, key),
        assignee: assignee ? user(assignee) : null,
        reporter: user(REPORTED_BY[site][key] ?? DEFAULT_REPORTER[site]),
        customfield_10016: points,
        resolutiondate: TIMES[site][key]?.done !== undefined ? jiraDateTime(at(TIMES[site][key].done)) : null,
        duedate: TIMES[site][key]?.due !== undefined ? at(TIMES[site][key].due).toISOString().slice(0, 10) : null,
        // Created a week before work started, or per TIMES, or 10 days ago.
        created: jiraDateTime(
          at(TIMES[site][key]?.created ?? (TIMES[site][key]?.start !== undefined ? TIMES[site][key].start - 7 : -10), 9),
        ),
        fixVersions: (FIX_VERSIONS[site][key] ?? []).map((slug) => versionObj(site, VERSIONS[site][slug])),
        parent: parent ? linkedIssueRef(site, rows.get(parent)) : undefined,
        issuelinks: [],
      },
    };
  });
  const byKey = new Map(issues.map((i) => [i.key, i]));
  for (const [s, id, typeName, outKey, inKey] of LINKS) {
    if (s !== site) continue;
    const type = { ...LINK_TYPES[typeName], self: `${SITES[site]}/rest/api/3/issueLinkType/${LINK_TYPES[typeName].id}` };
    const self = `${SITES[site]}/rest/api/3/issueLink/${id}`;
    // On the source issue, the other end is the outwardIssue.
    byKey.get(outKey).fields.issuelinks.push({ id, self, type, outwardIssue: linkedIssueRef(site, rows.get(inKey)) });
    byKey.get(inKey).fields.issuelinks.push({ id, self, type, inwardIssue: linkedIssueRef(site, rows.get(outKey)) });
  }
  const remoteLinks = {};
  for (const [s, fromKey, rid, relationship, url, title] of REMOTE) {
    if (s !== site) continue;
    const isJira = url.includes(".atlassian.net/browse/");
    (remoteLinks[fromKey] ??= []).push({
      id: Number(rid),
      self: `${SITES[site]}/rest/api/3/issue/${fromKey}/remotelink/${rid}`,
      globalId: isJira ? `appId=mock&issueId=${title}` : `url=${url}`,
      application: isJira ? { type: "com.atlassian.jira", name: "Jira" } : {},
      relationship,
      object: { url, title, icon: {} },
    });
  }
  // Status changelogs, keyed by Jira issue id, in the bulkfetch `changeHistories` shape.
  const statusId = (name) => statusObj(name).id;
  const changelogs = {};
  for (const issue of issues) {
    const t = TIMES[site][issue.key];
    if (!t?.start && t?.start !== 0) continue;
    const histories = [];
    const change = (offset, from, to) =>
      histories.push({
        id: String(histories.length + 1),
        created: jiraDateTime(at(offset, 10)),
        items: [
          { field: "status", fieldtype: "jira", fieldId: "status", from: statusId(from), fromString: from, to: statusId(to), toString: to },
        ],
      });
    change(t.start, "To Do", "In Progress");
    if (t.review !== undefined) change(t.review, "In Progress", "In Review");
    if (t.done !== undefined) change(t.done, t.review !== undefined ? "In Review" : "In Progress", issue.fields.status.name);
    changelogs[issue.id] = histories;
  }
  return { issues, remoteLinks, changelogs };
}

const linkTypes = { issueLinkTypes: Object.values(LINK_TYPES) };
// `GET /rest/api/3/status` shape; the same workflow on both mock sites.
const statuses = Object.keys(STATUS).map((name) => ({ ...statusObj(name), statusCategory: CATS[STATUS[name]] }));

for (const site of Object.keys(SITES)) {
  const myself = { ...user(ME), emailAddress: "jonas.berg@example.com", active: true };
  writeFileSync(
    join(out, `${site}.json`),
    JSON.stringify(
      {
        generatedOn: GENERATED_ON.toISOString().slice(0, 10),
        ...build(site),
        statuses,
        priorities: Object.keys(PRIORITIES).map((name) => priorityDef(site, name)),
        myself,
      },
      null,
      2,
    ) + "\n",
  );
}
writeFileSync(join(out, "linkTypes.json"), JSON.stringify(linkTypes, null, 2) + "\n");

// ---- GitHub ------------------------------------------------------------------
// Issues and pull requests as the GraphQL fragments in src-tauri/src/github/queries/ return them.
// Each relationship is declared once below and written onto both ends, as GitHub reports it.

const GH = "https://github.com";
const ghUser = (login, name) => ({ login, name, avatarUrl: "" });
const GH_USERS = { jonas: ghUser("jonasberg", ME), dana: ghUser("danaw", "Dana Whitfield"), priya: ghUser("priyar", "Priya Raman") };
const GH_MILESTONE = { id: "MI_v2", title: "Checkout v2 (web)", dueOn: at(10, 0).toISOString(), state: "OPEN" };

// [key, kind, state, title, author, assignee|null, extra]; state: open | completed | not_planned | draft | merged.
// An issue's `status` is its native status, [name, category key]; one without keeps to its state.
const GH_ITEMS = [
  [
    "acme/web#30",
    "issue",
    "open",
    "Checkout v2 web rollout",
    "dana",
    "dana",
    {
      type: "Feature",
      milestone: true,
      created: -12,
      status: ["In progress", "started"],
      fields: { priority: "High", target: 10 },
    },
  ],
  [
    "acme/web#31",
    "issue",
    "open",
    "Card form redesign",
    "dana",
    "jonas",
    { type: "Task", milestone: true, created: -9, status: ["In review", "started"], fields: { priority: "Urgent", effort: 5, target: 6 } },
  ],
  [
    "acme/web#32",
    "issue",
    "completed",
    "Saved cards list",
    "dana",
    "priya",
    { type: "Task", milestone: true, created: -9, closed: -1, status: ["Done", "completed"] },
  ],
  [
    "acme/api#12",
    "issue",
    "open",
    "Card tokenization endpoint",
    "priya",
    "priya",
    {
      type: "Task",
      created: -6,
      status: ["Backlog", "backlog"],
      fields: { priority: "Urgent", effort: 3 },
      body: `Needed by the checkout work in [CORE-11](${SITES.acme}/browse/CORE-11) before the web form can ship.`,
    },
  ],
  // Sub-issues of a sub-issue (#31): they nest two levels under the rollout.
  [
    "acme/web#33",
    "issue",
    "open",
    "Card form: field layout",
    "dana",
    "jonas",
    { type: "Task", milestone: true, created: -8, status: ["In progress", "started"], fields: { priority: "Medium", effort: 2 } },
  ],
  [
    "acme/web#34",
    "issue",
    "open",
    "Card form: error states",
    "dana",
    "jonas",
    { type: "Task", milestone: true, created: -8, status: ["Todo", "planned"], fields: { priority: "Low", effort: 1 } },
  ],
  ["acme/api#15", "issue", "not_planned", "Keep accepting v1 card tokens", "priya", null, { type: "Bug", created: -20, closed: -5 }],
  ["acme/web#42", "pr", "merged", "Saved cards UI", "priya", "priya", { milestone: true, created: -4, closed: -1 }],
  ["acme/web#45", "pr", "draft", "Card form v2", "jonas", "jonas", { milestone: true, created: -2 }],
  // Approved with no branch rule requiring reviews: GitHub's decision is null, and the review says it.
  ["acme/web#47", "pr", "open", "Card form v2: inline validation", "jonas", "jonas", { milestone: true, created: -1, approved: true }],
];
// [parent, child]
const GH_SUB_ISSUES = [
  ["acme/web#30", "acme/web#31"],
  ["acme/web#30", "acme/web#32"],
  ["acme/web#31", "acme/web#33"],
  ["acme/web#31", "acme/web#34"],
];
// [blocker, blocked]
const GH_BLOCKS = [["acme/api#12", "acme/web#31"]];
// [pull request, issue it closes]
const GH_CLOSES = [
  ["acme/web#42", "acme/web#32"],
  ["acme/web#45", "acme/web#31"],
];
// [pull request, pull request stacked on its branch]
const GH_STACKS = [["acme/web#45", "acme/web#47"]];
// [mentioned, mentioned in]
const GH_MENTIONS = [["acme/api#12", "acme/api#15"]];

const ghParts = (key) => {
  const [repo, n] = key.split("#");
  return { repo, number: Number(n) };
};
const ghRow = (key) => GH_ITEMS.find((r) => r[0] === key);
const ghLinked = (key) => {
  const [, kind, state, title, , , extra] = ghRow(key);
  const { repo, number } = ghParts(key);
  const base = { number, title, repository: { nameWithOwner: repo } };
  if (kind === "pr")
    return {
      __typename: "PullRequest",
      ...base,
      pullState: state === "merged" ? "MERGED" : "OPEN", // aliased: see pull_fragments.graphql
      isDraft: state === "draft",
      merged: state === "merged",
    };
  const closed = state !== "open";
  const issueState = closed ? "CLOSED" : "OPEN";
  const status = extra.status ? { name: extra.status[0], category: { key: extra.status[1], state: issueState } } : null;
  return { __typename: "Issue", ...base, state: issueState, stateReason: closed ? state.toUpperCase() : null, status };
};
// The organization's issue fields, as GitHub sets them up: Priority, Effort and Target date.
const GH_PRIORITY_OPTIONS = ["Urgent", "High", "Medium", "Low"].map((name, i) => ({ name, priority: i + 1 }));
const ghIssueFields = ({ priority, effort, target } = {}) => ({
  nodes: [
    ...(priority
      ? [{ __typename: "IssueFieldSingleSelectValue", name: priority, field: { name: "Priority", options: GH_PRIORITY_OPTIONS } }]
      : []),
    ...(effort === undefined ? [] : [{ __typename: "IssueFieldNumberValue", value: effort, field: { name: "Effort" } }]),
    ...(target === undefined
      ? []
      : [{ __typename: "IssueFieldDateValue", value: at(target, 0).toISOString().slice(0, 10), field: { name: "Target date" } }]),
  ],
});
const crossRef = (source, willCloseTarget) => ({ __typename: "CrossReferencedEvent", willCloseTarget, source: ghLinked(source) });

function ghNode([key, kind, state, title, author, assignee, extra]) {
  const { repo, number } = ghParts(key);
  const linked = ghLinked(key);
  const node = {
    __typename: linked.__typename,
    id: `${kind === "pr" ? "PR" : "I"}_${repo.replace("/", "_")}_${number}`,
    number,
    title,
    url: `${GH}/${repo}/${kind === "pr" ? "pull" : "issues"}/${number}`,
    ...(kind === "pr" ? { pullState: linked.pullState } : { state: linked.state }),
    createdAt: at(extra.created ?? -7).toISOString(),
    closedAt: extra.closed === undefined ? null : at(extra.closed).toISOString(),
    // GitHub sends the Markdown and its rendered text; the text loses link URLs.
    body: extra.body ?? "",
    bodyText: (extra.body ?? "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"),
    repository: { nameWithOwner: repo },
    author: GH_USERS[author],
    assignees: { nodes: assignee ? [GH_USERS[assignee]] : [] },
    milestone: extra.milestone ? GH_MILESTONE : null,
  };
  const mentions = [
    ...GH_MENTIONS.filter(([a]) => a === key).map(([, b]) => crossRef(b, false)),
    ...GH_MENTIONS.filter(([, b]) => b === key).map(([a]) => crossRef(a, false)),
  ];
  if (kind === "pr") {
    const stackedOn = GH_STACKS.find(([, stacked]) => stacked === key)?.[0];
    return {
      ...node,
      repository: { ...node.repository, defaultBranchRef: { name: "main" } },
      isDraft: linked.isDraft,
      merged: linked.merged,
      reviewDecision: null,
      latestOpinionatedReviews: { nodes: extra.approved ? [{ state: "APPROVED" }] : [] },
      // Each pull request's head branch is pr-<number>.
      baseRefName: stackedOn ? `pr-${ghParts(stackedOn).number}` : "main",
      baseRef: { associatedPullRequests: { nodes: stackedOn ? [ghLinked(stackedOn)] : [], pageInfo: { hasNextPage: false } } },
      closingIssuesReferences: { nodes: GH_CLOSES.filter(([pr]) => pr === key).map(([, issue]) => ghLinked(issue)) },
      timelineItems: { nodes: mentions, pageInfo: { hasNextPage: false } },
    };
  }
  const parent = GH_SUB_ISSUES.find(([, child]) => child === key)?.[0];
  return {
    ...node,
    stateReason: linked.stateReason,
    status: linked.status,
    issueType: { name: extra.type },
    issueFieldValues: ghIssueFields(extra.fields),
    // `parent.parent` only says whether the parent is a sub-issue itself (see issue_fragments.graphql).
    parent: parent ? { ...ghLinked(parent), parent: GH_SUB_ISSUES.some(([, c]) => c === parent) ? { id: "parent" } : null } : null,
    subIssuesSummary: { total: GH_SUB_ISSUES.filter(([p]) => p === key).length },
    blockedBy: { nodes: GH_BLOCKS.filter(([, b]) => b === key).map(([a]) => ghLinked(a)) },
    blocking: { nodes: GH_BLOCKS.filter(([a]) => a === key).map(([, b]) => ghLinked(b)) },
    // A pull request that will close an issue shows on the issue as a cross-reference that closes it.
    timelineItems: {
      nodes: [...GH_CLOSES.filter(([, issue]) => issue === key).map(([pr]) => crossRef(pr, true)), ...mentions],
      pageInfo: { hasNextPage: false },
    },
  };
}

writeFileSync(
  join(out, "github.json"),
  JSON.stringify({ generatedOn: GENERATED_ON.toISOString().slice(0, 10), issues: GH_ITEMS.map(ghNode), viewer: GH_USERS.jonas }, null, 2) +
    "\n",
);

console.log(
  "wrote",
  Object.keys(SITES)
    .map((s) => `${s}.json`)
    .join(", "),
  "linkTypes.json, github.json",
);
