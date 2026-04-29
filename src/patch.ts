/**
 * Patches output/dependency-graph.json with three fixes:
 * 1. Semantic contact-lookup deps for Send Email / Forward Email
 * 2. Adds a "prompt" field to every user_input dependency
 * 3. Wires obvious ID params to their list/get resolver actions
 * Then regenerates output/graph.html.
 * Does NOT call the LLM or re-fetch from Composio.
 */
import { writeFile, readFile } from "fs/promises";

interface Dependency {
  param: string;
  resolved_by: string[];
  resolution_type: "action" | "user_input";
  confidence: "high" | "medium" | "low";
  reasoning: string;
  prompt?: string;
}

interface ActionNode {
  action: string;
  toolkit: string;
  description: string;
  required_params: Array<{ name: string; type: string; description: string; required: boolean }>;
  output_fields: string[];
  dependencies: Dependency[];
}

interface DependencyGraph {
  metadata: {
    generated_at: string;
    toolkits: string[];
    total_actions: number;
    total_dependency_edges: number;
    action_resolution_edges: number;
    user_input_edges: number;
  };
  actions: Record<string, ActionNode>;
  flat_edges: Array<{
    action: string;
    requires: string;
    resolved_by: string[];
    resolution_type: "action" | "user_input";
    confidence: "high" | "medium" | "low";
    prompt?: string;
  }>;
}

// ─── Prompt generator ───────────────────────────────────────────────────────

function generatePrompt(param: string, action: string): string {
  const p = param.toLowerCase();
  const a = action.toLowerCase();

  // Recipient / email
  if (["to", "recipient", "recipient_email"].includes(p)) return "Who should receive this email? (provide email address, or a name to look up)";
  if (p === "recipients") return "Who are the recipients? (email addresses or names to look up)";
  if (p === "cc") return "Who should be CC'd? (email addresses or names)";
  if (p === "bcc") return "Who should be BCC'd? (email addresses)";
  if (p === "email" || p === "email_address") {
    if (a.includes("delete") || a.includes("remove")) return `What is the email address to ${a.includes("delete") ? "delete" : "remove"}?`;
    return "What is the email address?";
  }

  // Content
  if (["body", "message", "content", "text", "html_body", "message_body"].includes(p)) return "What should the message body contain?";
  if (p === "subject") return "What is the email subject line?";
  if (p === "description") return "What is the description?";
  if (p === "summary") return "What is the summary?";
  if (p === "title" || p === "name") {
    if (a.includes("create") || a.includes("new") || a.includes("add")) return `What should the ${param} be?`;
    return `What is the ${param}?`;
  }
  if (["query", "q", "search_query", "search", "keyword", "keywords"].includes(p)) return "What would you like to search for?";

  // Auth / webhook config
  if (p === "address") return "What is the webhook delivery URL?";
  if (p === "id" && (a.includes("watch") || a.includes("channel"))) return "Provide a unique UUID for this notification channel.";
  if (["client_id", "measurement_id", "property_id", "property_key", "tracking_id"].includes(p)) return `What is the ${param}? (from Google Analytics / Tag Manager settings)`;
  if (p === "token") return "What is the verification token for this webhook?";

  // Permission / roles
  if (p === "role") return "What permission role should be assigned? (e.g. reader, writer, owner)";
  if (p === "scope") return "What is the access scope? (e.g. user email, group, domain, or 'default')";
  if (p === "permission") return "What permission level should be granted?";

  // GitHub-specific
  if (p === "repo" || p === "repository") return "What is the repository name?";
  if (p === "owner") return "Who is the repository owner? (GitHub username or org)";
  if (p === "org" || p === "organization") return "What is the GitHub organization name?";
  if (p === "branch") return "What is the branch name?";
  if (["sha", "commit_sha", "ref", "base_sha", "head_sha"].includes(p)) return "What is the commit SHA or ref?";
  if (p === "tag" || p === "tag_name") return "What is the tag name?";
  if (p === "username" || p === "user") return "What is the GitHub username?";
  if (p === "label_name" || p === "label") return "What is the label name?";
  if (p === "milestone") return "What is the milestone number?";
  if (p === "state") return "What state filter should be used? (e.g. open / closed / all)";
  if (p === "assignee") return "What is the assignee's GitHub username?";
  if (["path", "file_path", "filepath"].includes(p)) return "What is the file path?";
  if (p === "message" && a.includes("commit")) return "What is the commit message?";
  if (["issue_number", "pull_number", "pr_number"].includes(p)) {
    const resource = p.replace("_number", "").replace("_", " ");
    return `What is the ${resource} number?`;
  }
  if (p === "comment_body" || (p === "body" && a.includes("comment"))) return "What should the comment say?";
  if (p === "run_id") return "What is the workflow run ID?";
  if (p === "job_id") return "What is the job ID?";
  if (p === "workflow_id" || p === "workflow") return "What is the workflow ID or filename (e.g. ci.yml)?";
  if (p === "release_id") return "What is the release ID?";
  if (p === "asset_id") return "What is the release asset ID?";

  // Generic ID patterns
  if (p.endsWith("_id")) {
    const resource = p.slice(0, -3).replace(/_/g, " ");
    return `What is the ${resource} ID?`;
  }
  if (p.endsWith("_number")) {
    const resource = p.slice(0, -7).replace(/_/g, " ");
    return `What is the ${resource} number?`;
  }

  // Google-specific
  if (p === "spreadsheet_id") return "What is the Google Spreadsheet ID or URL?";
  if (p === "document_id") return "What is the Google Document ID or URL?";
  if (p === "calendar_id") return "What is the calendar ID? (e.g. 'primary' or a calendar email)";
  if (p === "event_id") return "What is the calendar event ID?";
  if (p === "file_id") return "What is the Google Drive file ID?";
  if (p === "draft_id") return "What is the Gmail draft ID?";
  if (p === "thread_id") return "What is the Gmail thread ID?";
  if (p === "message_id") return "What is the Gmail message ID?";
  if (p === "filter_id") return "What is the Gmail filter ID?";
  if (p === "label_id") return "What is the Gmail label ID?";
  if (p === "drive_id") return "What is the shared drive ID?";

  // Fallback
  return `What is the value for "${param}"?`;
}

// ─── ID-to-resolver map ──────────────────────────────────────────────────────

// Only wire params that have clear, unambiguous resolvers in the graph.
// Key: param name (lowercased). Value: { resolvers, confidence, reasoning, toolkitFilter? }
// toolkitFilter: if set, only apply to actions from that toolkit.

const ID_RESOLVER_MAP: Record<string, {
  resolved_by: string[];
  confidence: "high" | "medium" | "low";
  reasoning: string;
  toolkitFilter?: string;
}> = {
  draft_id: {
    resolved_by: ["List Drafts", "Get Draft"],
    confidence: "high",
    reasoning: "draft_id is returned by List Drafts or Get Draft",
    toolkitFilter: "googlesuper",
  },
  // Calendar event_id — only for googlesuper, not GitHub issue events
  event_id: {
    resolved_by: ["List Events", "List Events from All Calendars"],
    confidence: "high",
    reasoning: "event_id is returned by List Events or List Events from All Calendars",
    toolkitFilter: "googlesuper",
  },
  document_id: {
    resolved_by: ["Find file", "Get document by id", "Search Documents"],
    confidence: "high",
    reasoning: "document_id is returned by Find file or Search Documents",
    toolkitFilter: "googlesuper",
  },
  spreadsheet_id: {
    resolved_by: ["Find file", "Search Spreadsheets", "Get spreadsheet info"],
    confidence: "high",
    reasoning: "spreadsheet_id is returned by Find file or Search Spreadsheets",
    toolkitFilter: "googlesuper",
  },
  filter_id: {
    resolved_by: ["List Gmail filters", "Get Gmail filter"],
    confidence: "high",
    reasoning: "filter_id is returned by List Gmail filters",
    toolkitFilter: "googlesuper",
  },
  label_id: {
    resolved_by: ["List Gmail labels", "Get label details"],
    confidence: "high",
    reasoning: "label_id is returned by List Gmail labels",
    toolkitFilter: "googlesuper",
  },
  reply_id: {
    resolved_by: ["List Replies to Comment", "Get Reply"],
    confidence: "high",
    reasoning: "reply_id is returned by List Replies to Comment",
    toolkitFilter: "googlesuper",
  },
};

// ─── Load graph ──────────────────────────────────────────────────────────────

console.log("Loading dependency-graph.json...");
const graph: DependencyGraph = JSON.parse(await readFile("output/dependency-graph.json", "utf-8"));
const actions = graph.actions;

let fix1Count = 0;
let fix2Count = 0;
let fix3Count = 0;

// ─── Fix 1: Send Email + Forward Email contact-lookup deps ───────────────────

console.log("\nFix 1: Wiring contact resolvers for email send/forward...");

const sendEmail = actions["Send Email"];
if (sendEmail) {
  // Composio marks all params optional, so required_params is empty.
  // We inject the semantically mandatory ones with their deps.
  sendEmail.dependencies = [
    {
      param: "to",
      resolved_by: ["Search People", "Get contacts", "Get People"],
      resolution_type: "action",
      confidence: "medium",
      reasoning: "If recipient is known only by name, Search People or Get contacts resolves the email address. If already known, user provides directly.",
      prompt: "Who should receive this email? (provide email address, or a name to look up)",
    },
    {
      param: "cc",
      resolved_by: ["Search People", "Get contacts"],
      resolution_type: "action",
      confidence: "low",
      reasoning: "CC recipients can be name-resolved via Search People if email address is unknown",
      prompt: "Who should be CC'd? (email addresses or names to look up — leave blank to skip)",
    },
    {
      param: "bcc",
      resolved_by: [],
      resolution_type: "user_input",
      confidence: "high",
      reasoning: "BCC recipients must be explicitly specified by the user",
      prompt: "Who should be BCC'd? (email addresses — leave blank to skip)",
    },
    {
      param: "subject",
      resolved_by: [],
      resolution_type: "user_input",
      confidence: "high",
      reasoning: "Email subject must be composed by the user",
      prompt: "What is the email subject line?",
    },
    {
      param: "body",
      resolved_by: [],
      resolution_type: "user_input",
      confidence: "high",
      reasoning: "Email body content must be composed by the user",
      prompt: "What should the email body say?",
    },
  ];
  fix1Count++;
  console.log("  Patched: Send Email");
}

const forwardEmail = actions["Forward email message"];
if (forwardEmail) {
  for (const dep of forwardEmail.dependencies) {
    if (dep.param === "recipients") {
      dep.resolved_by = ["Search People", "Get contacts", "Get People"];
      dep.resolution_type = "action";
      dep.confidence = "medium";
      dep.reasoning =
        "If recipients are known only by name, Search People or Get contacts resolves their email addresses. If email addresses are already known, user provides them directly.";
      dep.prompt = "Who should this be forwarded to? (email addresses, or names to look up)";
      fix1Count++;
      console.log("  Patched: Forward email message → recipients");
    }
  }
}

// ─── Fix 3: Wire obvious ID params to resolvers ──────────────────────────────
// (Done before Fix 2 so the new action deps also get prompts in Fix 2)

console.log("\nFix 3: Wiring ID params to resolver actions...");

for (const [actionId, action] of Object.entries(actions)) {
  for (const dep of action.dependencies) {
    if (dep.resolution_type !== "user_input") continue;
    if (dep.resolved_by.length > 0) continue; // already has resolvers

    const mapping = ID_RESOLVER_MAP[dep.param.toLowerCase()];
    if (!mapping) continue;

    // Enforce toolkit filter if set
    if (mapping.toolkitFilter && action.toolkit !== mapping.toolkitFilter) continue;

    // Verify at least one resolver actually exists in the graph
    const validResolvers = mapping.resolved_by.filter((r) => actions[r]);
    if (validResolvers.length === 0) continue;

    dep.resolved_by = validResolvers;
    dep.resolution_type = "action";
    dep.confidence = mapping.confidence;
    dep.reasoning = mapping.reasoning;
    fix3Count++;
  }
}

console.log(`  Wired ${fix3Count} ID params to resolver actions`);

// ─── Fix 2: Add prompt field to all user_input deps ─────────────────────────

console.log("\nFix 2: Adding prompt fields to user_input edges...");

for (const [actionId, action] of Object.entries(actions)) {
  for (const dep of action.dependencies) {
    if (dep.resolution_type === "user_input" && !dep.prompt) {
      dep.prompt = generatePrompt(dep.param, actionId);
      fix2Count++;
    }
    // Also add prompts to action-type deps that are contact lookups (user may
    // want to provide email directly instead of triggering a lookup)
    if (dep.resolution_type === "action" && !dep.prompt) {
      const p = dep.param.toLowerCase();
      if (["to", "cc", "bcc", "recipients", "recipient", "recipient_email"].includes(p)) {
        dep.prompt = generatePrompt(dep.param, actionId);
      }
    }
  }
}

console.log(`  Added prompts to ${fix2Count} user_input deps`);

// ─── Recompute flat_edges ────────────────────────────────────────────────────

console.log("\nRebuilding flat_edges...");
const flat_edges: DependencyGraph["flat_edges"] = [];
for (const node of Object.values(actions)) {
  for (const dep of node.dependencies) {
    flat_edges.push({
      action: node.action,
      requires: dep.param,
      resolved_by: dep.resolved_by,
      resolution_type: dep.resolution_type,
      confidence: dep.confidence,
      ...(dep.prompt ? { prompt: dep.prompt } : {}),
    });
  }
}

const action_resolution_edges = flat_edges.filter((e) => e.resolution_type === "action").length;
const user_input_edges = flat_edges.filter((e) => e.resolution_type === "user_input").length;

graph.flat_edges = flat_edges;
graph.metadata.generated_at = new Date().toISOString();
graph.metadata.total_dependency_edges = flat_edges.length;
graph.metadata.action_resolution_edges = action_resolution_edges;
graph.metadata.user_input_edges = user_input_edges;

console.log(`  action edges: ${action_resolution_edges}, user_input edges: ${user_input_edges}`);

// ─── Save graph ──────────────────────────────────────────────────────────────

await writeFile("output/dependency-graph.json", JSON.stringify(graph, null, 2), "utf-8");
console.log("  Saved → output/dependency-graph.json");

// ─── Regenerate HTML ─────────────────────────────────────────────────────────

function getToolkitColor(toolkit: string): string {
  const map: Record<string, string> = {
    googlesuper: "#4285F4",
    gmail: "#EA4335",
    "google-drive": "#34A853",
    "google-calendar": "#FBBC04",
    "google-contacts": "#9C27B0",
    github: "#F97316",
  };
  const lower = toolkit.toLowerCase();
  for (const [key, color] of Object.entries(map)) {
    if (lower.includes(key)) return color;
  }
  return "#6B7280";
}

function generateHTML(g: DependencyGraph): string {
  const nodes = Object.values(g.actions).map((a) => ({
    id: a.action,
    toolkit: a.toolkit,
    description: a.description,
    required_params: a.required_params,
    output_fields: a.output_fields,
    color: getToolkitColor(a.toolkit),
    dep_count: a.dependencies.filter((d) => d.resolution_type === "action").length,
  }));

  const links: Array<{ source: string; target: string; param: string; confidence: string }> = [];
  for (const action of Object.values(g.actions)) {
    for (const dep of action.dependencies) {
      if (dep.resolution_type === "action") {
        for (const resolver of dep.resolved_by) {
          links.push({ source: resolver, target: action.action, param: dep.param, confidence: dep.confidence });
        }
      }
    }
  }

  const toolkits = [...new Set(nodes.map((n) => n.toolkit))];

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Tool Dependency Graph</title>
<script src="https://cdn.jsdelivr.net/npm/d3@7"></script>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #0f1117; color: #e2e8f0; height: 100vh; display: flex; flex-direction: column; }
  #header { padding: 12px 20px; background: #1a1d27; border-bottom: 1px solid #2d3148; display: flex; align-items: center; gap: 16px; flex-shrink: 0; }
  #header h1 { font-size: 18px; font-weight: 700; color: #fff; }
  #header .stats { font-size: 12px; color: #94a3b8; display: flex; gap: 16px; }
  #header .stat { background: #252837; padding: 4px 10px; border-radius: 20px; }
  #search { margin-left: auto; background: #252837; border: 1px solid #3d4268; color: #e2e8f0; padding: 6px 14px; border-radius: 8px; font-size: 13px; width: 240px; outline: none; }
  #search:focus { border-color: #6366f1; }
  #toolbar { padding: 8px 20px; background: #151821; border-bottom: 1px solid #2d3148; display: flex; gap: 8px; align-items: center; flex-shrink: 0; }
  .filter-btn { padding: 4px 12px; border-radius: 20px; border: 1px solid #3d4268; background: transparent; color: #94a3b8; font-size: 12px; cursor: pointer; transition: all 0.15s; white-space: nowrap; }
  .filter-btn:hover { border-color: #6366f1; color: #e2e8f0; }
  .filter-btn.active { background: #6366f1; border-color: #6366f1; color: #fff; }
  #main { display: flex; flex: 1; overflow: hidden; }
  #graph-container { flex: 1; position: relative; overflow: hidden; }
  svg { width: 100%; height: 100%; }
  #sidebar { width: 340px; background: #1a1d27; border-left: 1px solid #2d3148; overflow-y: auto; flex-shrink: 0; display: none; }
  #sidebar.visible { display: block; }
  #sidebar-content { padding: 16px; }
  .sidebar-title { font-size: 13px; font-weight: 700; color: #fff; margin-bottom: 4px; word-break: break-all; }
  .sidebar-toolkit { font-size: 11px; color: #94a3b8; margin-bottom: 10px; }
  .sidebar-desc { font-size: 12px; color: #cbd5e1; line-height: 1.5; margin-bottom: 14px; }
  .sidebar-section { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.08em; color: #6366f1; margin-bottom: 6px; margin-top: 14px; }
  .param-item { font-size: 12px; background: #252837; border-radius: 6px; padding: 8px 10px; margin-bottom: 6px; }
  .param-name { font-weight: 600; color: #e2e8f0; font-family: monospace; }
  .param-type { font-size: 10px; color: #94a3b8; margin-left: 6px; }
  .param-desc { color: #94a3b8; font-size: 11px; margin-top: 3px; }
  .param-prompt { color: #818cf8; font-size: 11px; margin-top: 4px; font-style: italic; }
  .resolver { display: inline-block; background: #1e3a5f; color: #60a5fa; font-size: 10px; padding: 2px 7px; border-radius: 10px; margin: 2px 2px 0 0; cursor: pointer; font-family: monospace; }
  .resolver:hover { background: #1e40af; }
  .output-field { display: inline-block; background: #1a3a2a; color: #4ade80; font-size: 10px; padding: 2px 7px; border-radius: 10px; margin: 2px 2px 0 0; font-family: monospace; }
  .confidence-high { color: #4ade80; }
  .confidence-medium { color: #fbbf24; }
  .confidence-low { color: #f87171; }
  #legend { position: absolute; bottom: 16px; left: 16px; background: rgba(26,29,39,0.9); border: 1px solid #2d3148; border-radius: 10px; padding: 12px 16px; font-size: 12px; }
  .legend-item { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .legend-dot { width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0; }
  .node circle { cursor: pointer; }
  .node text { pointer-events: none; font-size: 9px; fill: #e2e8f0; }
  .node.highlighted circle { stroke: #fff; stroke-width: 3px; }
  .node.faded { opacity: 0.2; }
  .link { fill: none; stroke-opacity: 0.5; }
  .link.highlighted { stroke-opacity: 1; stroke-width: 2.5px; }
  .link.faded { opacity: 0.05; }
  .link-label { font-size: 9px; fill: #94a3b8; }
  #tooltip { position: absolute; background: rgba(26,29,39,0.95); border: 1px solid #3d4268; border-radius: 8px; padding: 8px 12px; font-size: 12px; pointer-events: none; max-width: 280px; display: none; }
  #tooltip strong { color: #fff; font-family: monospace; font-size: 11px; }
  #tooltip .tip-param { color: #60a5fa; font-size: 11px; }
  #close-sidebar { position: absolute; top: 8px; right: 8px; background: none; border: none; color: #94a3b8; cursor: pointer; font-size: 18px; padding: 4px; }
  #close-sidebar:hover { color: #fff; }
  .empty-state { color: #4a5568; font-size: 12px; font-style: italic; }
</style>
</head>
<body>
<div id="header">
  <h1>Tool Dependency Graph</h1>
  <div class="stats">
    <span class="stat">${nodes.length} actions</span>
    <span class="stat">${links.length} dep edges</span>
    <span class="stat">${g.metadata.toolkits.join(", ")}</span>
  </div>
  <input id="search" type="text" placeholder="Search actions..." />
</div>
<div id="toolbar">
  <span style="font-size:12px;color:#94a3b8;margin-right:4px">Filter:</span>
  <button class="filter-btn active" data-toolkit="all">All</button>
  ${toolkits.map((t) => `<button class="filter-btn" data-toolkit="${t}" style="border-color:${getToolkitColor(t)}40">${t}</button>`).join("")}
  <span style="margin-left:auto;font-size:11px;color:#4a5568">Scroll to zoom · Drag to pan · Click node for details</span>
</div>
<div id="main">
  <div id="graph-container">
    <svg id="svg"></svg>
    <div id="legend">
      ${toolkits.map((t) => `<div class="legend-item"><div class="legend-dot" style="background:${getToolkitColor(t)}"></div><span>${t}</span></div>`).join("")}
      <div class="legend-item" style="margin-top:8px;border-top:1px solid #2d3148;padding-top:8px">
        <svg width="30" height="12"><line x1="0" y1="6" x2="24" y2="6" stroke="#6b7280" stroke-width="1.5" marker-end="url(#arr-legend)"/></svg>
        <span style="color:#94a3b8">resolves parameter</span>
      </div>
    </div>
    <div id="tooltip"></div>
  </div>
  <div id="sidebar">
    <button id="close-sidebar">×</button>
    <div id="sidebar-content"></div>
  </div>
</div>
<script>
const graphData = ${JSON.stringify({ nodes, links })};
const allActions = ${JSON.stringify(g.actions)};

const width = document.getElementById('graph-container').offsetWidth;
const height = document.getElementById('graph-container').offsetHeight;
const svg = d3.select('#svg').attr('viewBox', \`0 0 \${width} \${height}\`);

const defs = svg.append('defs');
const colors = [...new Set(graphData.nodes.map(n => n.color))];
colors.forEach(color => {
  defs.append('marker')
    .attr('id', \`arr-\${color.replace('#','')}\`)
    .attr('viewBox', '0 -4 10 8').attr('refX', 18).attr('refY', 0)
    .attr('markerWidth', 6).attr('markerHeight', 6).attr('orient', 'auto')
    .append('path').attr('d', 'M0,-4L10,0L0,4').attr('fill', color).attr('fill-opacity', 0.7);
});
defs.append('marker').attr('id', 'arr-legend')
  .attr('viewBox', '0 -4 10 8').attr('refX', 10).attr('refY', 0)
  .attr('markerWidth', 6).attr('markerHeight', 6).attr('orient', 'auto')
  .append('path').attr('d', 'M0,-4L10,0L0,4').attr('fill', '#6b7280');

const g = svg.append('g');
const zoom = d3.zoom().scaleExtent([0.05, 4]).on('zoom', e => g.attr('transform', e.transform));
svg.call(zoom);

let currentFilter = 'all';
let highlightedNode = null;

function buildGraph(filter) {
  g.selectAll('*').remove();
  const filteredNodes = filter === 'all' ? graphData.nodes : graphData.nodes.filter(n => n.toolkit === filter);
  const nodeIds = new Set(filteredNodes.map(n => n.id));
  const filteredLinks = graphData.links.filter(l => nodeIds.has(l.source) && nodeIds.has(l.target));

  const linkGroup = g.append('g').attr('class', 'links');
  const nodeGroup = g.append('g').attr('class', 'nodes');

  const simulation = d3.forceSimulation(filteredNodes)
    .force('link', d3.forceLink(filteredLinks).id(d => d.id).distance(120).strength(0.4))
    .force('charge', d3.forceManyBody().strength(-300))
    .force('center', d3.forceCenter(width / 2, height / 2))
    .force('collision', d3.forceCollide().radius(28));

  const link = linkGroup.selectAll('.link')
    .data(filteredLinks).join('path')
    .attr('class', 'link')
    .attr('stroke', d => {
      const src = filteredNodes.find(n => n.id === (typeof d.source === 'object' ? d.source.id : d.source));
      return src ? src.color : '#6b7280';
    })
    .attr('stroke-width', 1.5)
    .attr('marker-end', d => {
      const src = filteredNodes.find(n => n.id === (typeof d.source === 'object' ? d.source.id : d.source));
      return \`url(#arr-\${(src ? src.color : '#6b7280').replace('#','')})\`;
    })
    .attr('stroke-dasharray', d => d.confidence === 'low' ? '4,3' : d.confidence === 'medium' ? '8,3' : null);

  const linkLabel = linkGroup.selectAll('.link-label')
    .data(filteredLinks).join('text')
    .attr('class', 'link-label')
    .text(d => d.param)
    .attr('text-anchor', 'middle')
    .style('display', 'none');

  const node = nodeGroup.selectAll('.node')
    .data(filteredNodes).join('g')
    .attr('class', 'node')
    .call(d3.drag()
      .on('start', (e, d) => { if (!e.active) simulation.alphaTarget(0.3).restart(); d.fx = d.x; d.fy = d.y; })
      .on('drag', (e, d) => { d.fx = e.x; d.fy = e.y; })
      .on('end', (e, d) => { if (!e.active) simulation.alphaTarget(0); d.fx = null; d.fy = null; }));

  const radius = d => Math.max(10, Math.min(20, 10 + d.dep_count * 2));

  node.append('circle')
    .attr('r', radius)
    .attr('fill', d => d.color)
    .attr('fill-opacity', 0.85)
    .attr('stroke', d => d.color)
    .attr('stroke-width', 1.5)
    .attr('stroke-opacity', 0.5);

  node.append('text')
    .attr('dy', d => radius(d) + 11)
    .attr('text-anchor', 'middle')
    .text(d => d.id.slice(0, 24) + (d.id.length > 24 ? '…' : ''));

  const tooltip = document.getElementById('tooltip');
  node.on('mouseover', (e, d) => {
    tooltip.style.display = 'block';
    tooltip.style.left = (e.clientX + 12) + 'px';
    tooltip.style.top = (e.clientY - 10) + 'px';
    const depEdges = filteredLinks.filter(l => (typeof l.target === 'object' ? l.target.id : l.target) === d.id);
    tooltip.innerHTML = \`<strong>\${d.id}</strong><br><span style="color:#94a3b8;font-size:11px">\${d.toolkit}</span>
      \${depEdges.length > 0 ? \`<br><span class="tip-param">Needs: \${depEdges.map(l => l.param).join(', ')}</span>\` : ''}\`;
  }).on('mousemove', e => {
    tooltip.style.left = (e.clientX + 12) + 'px';
    tooltip.style.top = (e.clientY - 10) + 'px';
  }).on('mouseout', () => { tooltip.style.display = 'none'; });

  node.on('click', (e, d) => {
    e.stopPropagation();
    showSidebar(d.id, filteredLinks);
    highlightNode(d.id, filteredNodes, filteredLinks, link, node, linkLabel);
  });

  svg.on('click', () => {
    hideSidebar();
    resetHighlight(node, link, linkLabel);
    highlightedNode = null;
  });

  simulation.on('tick', () => {
    link.attr('d', d => {
      const sx = d.source.x, sy = d.source.y, tx = d.target.x, ty = d.target.y;
      const dx = tx - sx, dy = ty - sy;
      const dr = Math.sqrt(dx*dx + dy*dy) * 1.5;
      return \`M\${sx},\${sy}A\${dr},\${dr} 0 0,1 \${tx},\${ty}\`;
    });
    linkLabel.attr('x', d => (d.source.x + d.target.x) / 2).attr('y', d => (d.source.y + d.target.y) / 2 - 5);
    node.attr('transform', d => \`translate(\${d.x},\${d.y})\`);
  });

  zoom.on('zoom', e => {
    g.attr('transform', e.transform);
    linkLabel.style('display', e.transform.k > 1.2 ? null : 'none');
  });
}

function highlightNode(id, nodes, links, linkSel, nodeSel, labelSel) {
  highlightedNode = id;
  const connected = new Set([id]);
  links.forEach(l => {
    const src = typeof l.source === 'object' ? l.source.id : l.source;
    const tgt = typeof l.target === 'object' ? l.target.id : l.target;
    if (src === id) connected.add(tgt);
    if (tgt === id) connected.add(src);
  });
  nodeSel.classed('highlighted', d => d.id === id).classed('faded', d => !connected.has(d.id));
  linkSel.classed('highlighted', d => {
    const src = typeof d.source === 'object' ? d.source.id : d.source;
    const tgt = typeof d.target === 'object' ? d.target.id : d.target;
    return src === id || tgt === id;
  }).classed('faded', d => {
    const src = typeof d.source === 'object' ? d.source.id : d.source;
    const tgt = typeof d.target === 'object' ? d.target.id : d.target;
    return src !== id && tgt !== id;
  });
  labelSel.style('display', d => {
    const src = typeof d.source === 'object' ? d.source.id : d.source;
    const tgt = typeof d.target === 'object' ? d.target.id : d.target;
    return (src === id || tgt === id) ? null : 'none';
  });
}

function resetHighlight(nodeSel, linkSel, labelSel) {
  nodeSel.classed('highlighted faded', false);
  linkSel.classed('highlighted faded', false);
  labelSel.style('display', 'none');
}

function showSidebar(actionId, filteredLinks) {
  const action = allActions[actionId];
  if (!action) return;
  document.getElementById('sidebar').classList.add('visible');
  const incomingLinks = filteredLinks.filter(l => (typeof l.target === 'object' ? l.target.id : l.target) === actionId);

  const depsHtml = action.dependencies.map(dep => {
    const resolverBadges = dep.resolved_by.map(r => \`<span class="resolver" onclick="clickResolver('\${r}')">\${r}</span>\`).join('');
    const confClass = 'confidence-' + dep.confidence;
    const promptHtml = dep.prompt ? \`<div class="param-prompt">❓ \${dep.prompt}</div>\` : '';
    return \`<div class="param-item">
      <div><span class="param-name">\${dep.param}</span>
        <span class="param-type">\${dep.resolution_type === 'action' ? '🔗 action' : '👤 user'}</span>
        <span class="\${confClass}" style="float:right;font-size:10px">\${dep.confidence}</span>
      </div>
      \${dep.reasoning ? \`<div class="param-desc">\${dep.reasoning}</div>\` : ''}
      \${promptHtml}
      \${resolverBadges ? \`<div style="margin-top:4px">\${resolverBadges}</div>\` : ''}
    </div>\`;
  }).join('') || '<div class="empty-state">No required params</div>';

  const outputHtml = action.output_fields.map(f => \`<span class="output-field">\${f}</span>\`).join('') || '<div class="empty-state">No documented outputs</div>';

  const resolvedByHtml = incomingLinks.length > 0
    ? \`<div class="sidebar-section">Called Before This By</div>
       \${[...new Set(incomingLinks.map(l => typeof l.source === 'object' ? l.source.id : l.source))].map(s => \`<span class="resolver" onclick="clickResolver('\${s}')">\${s}</span>\`).join('')}\`
    : '';

  document.getElementById('sidebar-content').innerHTML = \`
    <div class="sidebar-title">\${actionId}</div>
    <div class="sidebar-toolkit">\${action.toolkit}</div>
    <div class="sidebar-desc">\${action.description || 'No description'}</div>
    <div class="sidebar-section">Parameters & Dependencies</div>
    \${depsHtml}
    <div class="sidebar-section">Output Fields</div>
    <div>\${outputHtml}</div>
    \${resolvedByHtml}
  \`;
}

function hideSidebar() { document.getElementById('sidebar').classList.remove('visible'); }

window.clickResolver = (id) => {
  const nodeData = graphData.nodes.find(n => n.id === id);
  if (nodeData) showSidebar(id, graphData.links);
};

document.getElementById('close-sidebar').onclick = hideSidebar;

document.querySelectorAll('.filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentFilter = btn.dataset.toolkit;
    buildGraph(currentFilter);
  });
});

document.getElementById('search').addEventListener('input', e => {
  const q = e.target.value.toLowerCase();
  if (!q) { document.querySelectorAll('.node').forEach(n => n.style.opacity = ''); return; }
  document.querySelectorAll('.node').forEach(el => {
    const d = d3.select(el).datum();
    el.style.opacity = d.id.toLowerCase().includes(q) ? '1' : '0.1';
  });
});

buildGraph('all');
</script>
</body>
</html>`;
}

console.log("\nRegenerating graph.html...");
const html = generateHTML(graph);
await writeFile("output/graph.html", html, "utf-8");
console.log("  Saved → output/graph.html");

console.log(`
╔══════════════════════════════════════════════╗
║  Patch complete                              ║
║  Fix 1: ${String(fix1Count).padEnd(3)} email actions patched          ║
║  Fix 2: ${String(fix2Count).padEnd(3)} prompt fields added            ║
║  Fix 3: ${String(fix3Count).padEnd(3)} ID params wired to resolvers   ║
╚══════════════════════════════════════════════╝
`);
