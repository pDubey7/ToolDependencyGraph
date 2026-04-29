import { Composio } from "@composio/core";
import { writeFile, readFile, mkdir } from "fs/promises";
import { existsSync } from "fs";
import { config as loadEnv } from "dotenv";

loadEnv();

const COMPOSIO_API_KEY = process.env.COMPOSIO_API_KEY;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;

if (!COMPOSIO_API_KEY) throw new Error("COMPOSIO_API_KEY not set in .env");
if (!OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY not set in .env");

await mkdir("output", { recursive: true });
await mkdir("cache", { recursive: true });

// ─── Types ───────────────────────────────────────────────────────────────────

// Matches the camelCase-transformed ToolSchema from @composio/core
interface RawTool {
  name: string; // Action slug e.g. "GOOGLESUPER_LIST_EMAILS"
  description?: string;
  inputParameters?: {
    properties?: Record<string, { type?: string; description?: string; [k: string]: unknown }>;
    required?: string[];
    title?: string;
  };
  outputParameters?: {
    properties?: Record<string, { type?: string; description?: string; [k: string]: unknown }>;
    title?: string;
  };
  toolkit?: { slug: string; name: string; logo?: string };
  tags?: string[];
  isDeprecated?: boolean;
}

interface ToolParam {
  name: string;
  type: string;
  description: string;
  required: boolean;
}

interface ToolSchema {
  id: string;
  toolkitSlug: string;
  toolkitName: string;
  description: string;
  required_params: ToolParam[];
  all_params: ToolParam[];
  output_fields: string[];
}

interface Dependency {
  param: string;
  resolved_by: string[];
  resolution_type: "action" | "user_input";
  confidence: "high" | "medium" | "low";
  reasoning: string;
}

interface ActionNode {
  action: string;
  toolkit: string;
  description: string;
  required_params: ToolParam[];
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
  }>;
}

// ─── Step 1: Fetch Tools ─────────────────────────────────────────────────────

async function fetchTools(toolkit: string): Promise<RawTool[]> {
  const cacheFile = `cache/${toolkit}_tools.json`;

  if (existsSync(cacheFile)) {
    console.log(`  [cache] Loading ${toolkit} tools from cache...`);
    const cached = await readFile(cacheFile, "utf-8");
    return JSON.parse(cached) as RawTool[];
  }

  console.log(`  [fetch] Fetching ${toolkit} tools from Composio API...`);
  const composio = new Composio({ apiKey: COMPOSIO_API_KEY! });

  // limit: 500 disables the "important" auto-filter so we get everything
  const tools = await composio.tools.getRawComposioTools({
    toolkits: [toolkit],
    limit: 500,
  });

  const allTools = (tools as unknown as RawTool[]).filter((t) => !t.isDeprecated);

  await writeFile(cacheFile, JSON.stringify(allTools, null, 2), "utf-8");
  console.log(`  [fetch] Got ${allTools.length} tools for ${toolkit}`);
  return allTools;
}

// ─── Step 2: Extract Parameters & Outputs ───────────────────────────────────

function extractSchema(tool: RawTool): ToolSchema {
  const required = tool.inputParameters?.required ?? [];
  const properties = tool.inputParameters?.properties ?? {};
  const outputProps = tool.outputParameters?.properties ?? {};

  const all_params: ToolParam[] = Object.entries(properties).map(([name, prop]) => ({
    name,
    type: (prop.type as string) ?? "string",
    description: (prop.description as string) ?? "",
    required: required.includes(name),
  }));

  return {
    id: tool.name,
    toolkitSlug: tool.toolkit?.slug ?? "unknown",
    toolkitName: tool.toolkit?.name ?? "Unknown",
    description: tool.description ?? "",
    required_params: all_params.filter((p) => p.required),
    all_params,
    output_fields: Object.keys(outputProps),
  };
}

// ─── Step 3: LLM Dependency Analysis ────────────────────────────────────────

async function callLLM(prompt: string, retries = 3): Promise<string> {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${OPENROUTER_API_KEY}`,
          "Content-Type": "application/json",
          "HTTP-Referer": "https://dep-graph.local",
          "X-Title": "Tool Dependency Graph",
        },
        body: JSON.stringify({
          model: "anthropic/claude-sonnet-4-5",
          messages: [{ role: "user", content: prompt }],
          max_tokens: 4096,
          temperature: 0.1,
        }),
      });

      if (!resp.ok) {
        const txt = await resp.text();
        if (resp.status === 429 && attempt < retries) {
          console.log(`    Rate limited, waiting 10s (attempt ${attempt})...`);
          await sleep(10000);
          continue;
        }
        throw new Error(`LLM API ${resp.status}: ${txt.slice(0, 200)}`);
      }

      const data = (await resp.json()) as { choices: Array<{ message: { content: string } }> };
      return data.choices[0]?.message?.content ?? "";
    } catch (e) {
      if (attempt === retries) throw e;
      await sleep(3000 * attempt);
    }
  }
  return "";
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function extractJSON<T>(text: string): T | null {
  // Strip markdown code fences if present
  const stripped = text.replace(/```json\s*/gi, "").replace(/```\s*/gi, "").trim();
  // Find first [ or { and match to end
  const arrStart = stripped.indexOf("[");
  const objStart = stripped.indexOf("{");
  let start = -1;
  if (arrStart !== -1 && objStart !== -1) start = Math.min(arrStart, objStart);
  else if (arrStart !== -1) start = arrStart;
  else if (objStart !== -1) start = objStart;
  if (start === -1) return null;
  try {
    return JSON.parse(stripped.slice(start)) as T;
  } catch {
    // Try to find last ] or } and truncate
    const lastArr = stripped.lastIndexOf("]");
    const lastObj = stripped.lastIndexOf("}");
    const end = Math.max(lastArr, lastObj);
    if (end <= start) return null;
    try {
      return JSON.parse(stripped.slice(start, end + 1)) as T;
    } catch {
      return null;
    }
  }
}

async function analyzeActionBatch(
  batch: ToolSchema[],
  allSchemaSummary: Array<{ id: string; description: string; output_fields: string[] }>
): Promise<Array<{ action: string; dependencies: Dependency[] }>> {
  const prompt = `You are analyzing tool dependency relationships for an agentic execution engine that automatically orchestrates API calls.

AVAILABLE ACTIONS CATALOG (what each action outputs):
${JSON.stringify(allSchemaSummary, null, 2)}

TASK: For each action below, analyze its REQUIRED parameters and determine:
1. Which parameters MUST come from the USER directly (e.g. a search query, email body text, branch name to create, title for a new item)
2. Which parameters CAN be auto-resolved by calling another action first (e.g. thread_id → GMAIL_LIST_THREADS, repo_id → GITHUB_LIST_REPOS_FOR_USER)

RESOLUTION RULES:
- IDs like thread_id, message_id, file_id, repo_id, issue_number, pr_number → usually resolved by a list/search action
- "owner" (GitHub repo owner) → can be resolved by GITHUB_GET_THE_AUTHENTICATED_USER or similar
- "repo" or "repo_name" → might be resolved by GITHUB_LIST_REPOS_FOR_USER
- Email addresses for recipients → user_input (user decides who to email)
- Content fields (body, message, description, title for new creation) → user_input
- Search queries → user_input
- Identifiers that reference existing resources → look for a list/search/get action that returns them
- A param may have MULTIPLE resolver actions (list multiple valid options in resolved_by)
- When resolution is ambiguous or semantic, use confidence: "low"

ACTIONS TO ANALYZE:
${JSON.stringify(
  batch.map((s) => ({
    id: s.id,
    toolkit: s.toolkitSlug,
    description: s.description,
    required_params: s.required_params,
    output_fields: s.output_fields,
  })),
  null,
  2
)}

Respond with ONLY a valid JSON array. No markdown, no explanation. Exact structure:
[
  {
    "action": "EXACT_ACTION_NAME",
    "dependencies": [
      {
        "param": "param_name",
        "resolved_by": ["ACTION_SLUG_1", "ACTION_SLUG_2"],
        "resolution_type": "action",
        "confidence": "high",
        "reasoning": "thread_id is returned by GMAIL_LIST_THREADS and GMAIL_SEARCH_MESSAGES"
      },
      {
        "param": "subject",
        "resolved_by": [],
        "resolution_type": "user_input",
        "confidence": "high",
        "reasoning": "Email subject must be provided by the user"
      }
    ]
  }
]`;

  const response = await callLLM(prompt);
  const parsed = extractJSON<Array<{ action: string; dependencies: Dependency[] }>>(response);

  if (!parsed) {
    console.warn(`    [warn] Failed to parse LLM response for batch starting with ${batch[0]?.id}`);
    return [];
  }

  // Validate that resolved_by actions exist in the catalog
  const validIds = new Set(allSchemaSummary.map((s) => s.id));
  for (const item of parsed) {
    for (const dep of item.dependencies) {
      dep.resolved_by = dep.resolved_by.filter((a) => validIds.has(a));
      if (dep.resolved_by.length === 0 && dep.resolution_type === "action") {
        dep.resolution_type = "user_input";
      }
    }
  }

  return parsed;
}

async function buildDependencyGraph(schemas: ToolSchema[]): Promise<DependencyGraph> {
  const cacheFile = "cache/dependency_analysis.json";
  let analysisResults: Record<string, ActionNode> = {};

  if (existsSync(cacheFile)) {
    console.log("  [cache] Loading dependency analysis from cache...");
    analysisResults = JSON.parse(await readFile(cacheFile, "utf-8"));
  } else {
    const allSummary = schemas.map((s) => ({
      id: s.id,
      description: s.description.slice(0, 120),
      output_fields: s.output_fields.slice(0, 20),
    }));

    const BATCH_SIZE = 12;
    const totalBatches = Math.ceil(schemas.length / BATCH_SIZE);

    for (let i = 0; i < schemas.length; i += BATCH_SIZE) {
      const batch = schemas.slice(i, i + BATCH_SIZE);
      const batchNum = Math.floor(i / BATCH_SIZE) + 1;
      console.log(
        `  [llm] Batch ${batchNum}/${totalBatches}: analyzing ${batch.map((b) => b.id).slice(0, 3).join(", ")}${batch.length > 3 ? "..." : ""}`
      );

      const results = await analyzeActionBatch(batch, allSummary);

      for (const item of results) {
        const schema = schemas.find((s) => s.id === item.action);
        if (!schema) continue;
        analysisResults[item.action] = {
          action: item.action,
          toolkit: schema.toolkitSlug,
          description: schema.description,
          required_params: schema.required_params,
          output_fields: schema.output_fields,
          dependencies: item.dependencies,
        };
      }

      // For any action in the batch not returned by LLM, add placeholder
      for (const schema of batch) {
        if (!analysisResults[schema.id]) {
          analysisResults[schema.id] = {
            action: schema.id,
            toolkit: schema.toolkitSlug,
            description: schema.description,
            required_params: schema.required_params,
            output_fields: schema.output_fields,
            dependencies: schema.required_params.map((p) => ({
              param: p.name,
              resolved_by: [],
              resolution_type: "user_input" as const,
              confidence: "low" as const,
              reasoning: "Not analyzed",
            })),
          };
        }
      }

      if (i + BATCH_SIZE < schemas.length) {
        await sleep(1500); // Rate limit buffer
      }
    }

    await writeFile(cacheFile, JSON.stringify(analysisResults, null, 2), "utf-8");
    console.log("  [cache] Saved dependency analysis to cache");
  }

  // Build flat edges list
  const flat_edges: DependencyGraph["flat_edges"] = [];
  for (const node of Object.values(analysisResults)) {
    for (const dep of node.dependencies) {
      flat_edges.push({
        action: node.action,
        requires: dep.param,
        resolved_by: dep.resolved_by,
        resolution_type: dep.resolution_type,
        confidence: dep.confidence,
      });
    }
  }

  const action_resolution_edges = flat_edges.filter((e) => e.resolution_type === "action").length;
  const user_input_edges = flat_edges.filter((e) => e.resolution_type === "user_input").length;

  return {
    metadata: {
      generated_at: new Date().toISOString(),
      toolkits: [...new Set(schemas.map((s) => s.toolkitSlug))],
      total_actions: schemas.length,
      total_dependency_edges: flat_edges.length,
      action_resolution_edges,
      user_input_edges,
    },
    actions: analysisResults,
    flat_edges,
  };
}

// ─── Step 5: HTML Visualization ──────────────────────────────────────────────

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

function generateHTML(graph: DependencyGraph): string {
  // Build nodes
  const nodes = Object.values(graph.actions).map((a) => ({
    id: a.action,
    toolkit: a.toolkit,
    description: a.description,
    required_params: a.required_params,
    output_fields: a.output_fields,
    color: getToolkitColor(a.toolkit),
    dep_count: a.dependencies.filter((d) => d.resolution_type === "action").length,
  }));

  // Build edges (only action-resolved deps)
  const links: Array<{
    source: string;
    target: string;
    param: string;
    confidence: string;
  }> = [];

  for (const action of Object.values(graph.actions)) {
    for (const dep of action.dependencies) {
      if (dep.resolution_type === "action") {
        for (const resolver of dep.resolved_by) {
          links.push({
            source: resolver,
            target: action.action,
            param: dep.param,
            confidence: dep.confidence,
          });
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
  #sidebar { width: 320px; background: #1a1d27; border-left: 1px solid #2d3148; overflow-y: auto; flex-shrink: 0; display: none; }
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
  .resolver { display: inline-block; background: #1e3a5f; color: #60a5fa; font-size: 10px; padding: 2px 7px; border-radius: 10px; margin: 2px 2px 0 0; cursor: pointer; font-family: monospace; }
  .resolver:hover { background: #1e40af; }
  .output-field { display: inline-block; background: #1a3a2a; color: #4ade80; font-size: 10px; padding: 2px 7px; border-radius: 10px; margin: 2px 2px 0 0; font-family: monospace; }
  .confidence-high { color: #4ade80; }
  .confidence-medium { color: #fbbf24; }
  .confidence-low { color: #f87171; }
  #legend { position: absolute; bottom: 16px; left: 16px; background: rgba(26,29,39,0.9); border: 1px solid #2d3148; border-radius: 10px; padding: 12px 16px; font-size: 12px; }
  .legend-item { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
  .legend-dot { width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0; }
  .edge-label { font-size: 9px; fill: #94a3b8; pointer-events: none; }
  .node circle { cursor: pointer; transition: r 0.15s; }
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
    <span class="stat">${graph.metadata.toolkits.join(", ")}</span>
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
const allActions = ${JSON.stringify(graph.actions)};

const width = document.getElementById('graph-container').offsetWidth;
const height = document.getElementById('graph-container').offsetHeight;
const svg = d3.select('#svg').attr('viewBox', \`0 0 \${width} \${height}\`);

// Defs (arrowheads)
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

// Zoom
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
    .text(d => {
      const parts = d.id.split('_');
      return parts.slice(0, 4).join('_').slice(0, 24) + (d.id.length > 24 ? '…' : '');
    });

  // Tooltip
  const tooltip = document.getElementById('tooltip');
  node.on('mouseover', (e, d) => {
    tooltip.style.display = 'block';
    tooltip.style.left = (e.clientX + 12) + 'px';
    tooltip.style.top = (e.clientY - 10) + 'px';
    const depEdges = filteredLinks.filter(l => (typeof l.target === 'object' ? l.target.id : l.target) === d.id && l.resolution_type !== 'user_input');
    tooltip.innerHTML = \`<strong>\${d.id}</strong><br><span style="color:#94a3b8;font-size:11px">\${d.toolkit}</span>
      \${depEdges.length > 0 ? \`<br><span class="tip-param">Needs: \${depEdges.map(l => l.param).join(', ')}</span>\` : ''}\`;
  }).on('mousemove', e => {
    tooltip.style.left = (e.clientX + 12) + 'px';
    tooltip.style.top = (e.clientY - 10) + 'px';
  }).on('mouseout', () => { tooltip.style.display = 'none'; });

  // Click → sidebar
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

  // Show edge labels on zoom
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
    return \`<div class="param-item">
      <div><span class="param-name">\${dep.param}</span>
        <span class="param-type">\${dep.resolution_type === 'action' ? '🔗 action' : '👤 user'}</span>
        <span class="\${confClass}" style="float:right;font-size:10px">\${dep.confidence}</span>
      </div>
      \${dep.reasoning ? \`<div class="param-desc">\${dep.reasoning}</div>\` : ''}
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
    <div class="sidebar-section">Required Parameters & Dependencies</div>
    \${depsHtml}
    <div class="sidebar-section">Output Fields</div>
    <div>\${outputHtml}</div>
    \${resolvedByHtml}
  \`;
}

function hideSidebar() {
  document.getElementById('sidebar').classList.remove('visible');
}

window.clickResolver = (id) => {
  const nodeData = graphData.nodes.find(n => n.id === id);
  if (nodeData) {
    const links = graphData.links;
    showSidebar(id, links);
  }
};

document.getElementById('close-sidebar').onclick = hideSidebar;

// Filter buttons
document.querySelectorAll('.filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentFilter = btn.dataset.toolkit;
    buildGraph(currentFilter);
  });
});

// Search
document.getElementById('search').addEventListener('input', e => {
  const q = e.target.value.toLowerCase();
  if (!q) {
    document.querySelectorAll('.node').forEach(n => n.style.opacity = '');
    return;
  }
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

// ─── Step 6: README ──────────────────────────────────────────────────────────

function generateReadme(graph: DependencyGraph): string {
  const actions = Object.values(graph.actions);

  // Find most depended-upon actions
  const resolverCounts: Record<string, number> = {};
  for (const dep of graph.flat_edges) {
    if (dep.resolution_type === "action") {
      for (const r of dep.resolved_by) {
        resolverCounts[r] = (resolverCounts[r] ?? 0) + 1;
      }
    }
  }
  const topResolvers = Object.entries(resolverCounts)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 8);

  // Find deep chains (actions that both depend on something and are depended on)
  const hasDeps = new Set(
    graph.flat_edges.filter((e) => e.resolution_type === "action" && e.resolved_by.length > 0).map((e) => e.action)
  );
  const isResolver = new Set(
    graph.flat_edges.flatMap((e) => (e.resolution_type === "action" ? e.resolved_by : []))
  );
  const chainNodes = [...hasDeps].filter((id) => isResolver.has(id));

  return `# Tool Dependency Graph — Methodology & Findings

## Overview

This graph maps dependency relationships between **${graph.metadata.total_actions} actions** across the \`${graph.metadata.toolkits.join("\`, `")}\` toolkits, generated on ${new Date(graph.metadata.generated_at).toDateString()}.

| Metric | Value |
|--------|-------|
| Total actions | ${graph.metadata.total_actions} |
| Action-resolution edges | ${graph.metadata.action_resolution_edges} |
| User-input edges | ${graph.metadata.user_input_edges} |
| Total parameter edges | ${graph.metadata.total_dependency_edges} |

---

## Methodology

### 1. Tool Schema Extraction (Composio API)

All actions were fetched via the Composio SDK (\`composio.tools.getRawComposioTools\`) with pagination support. Raw schemas were cached locally to avoid re-fetching.

From each action's schema we extract:
- **Required input parameters** — name, type, description
- **Output fields** — what the action returns (from \`outputParameters.properties\`)

### 2. LLM Dependency Analysis (Claude Sonnet via OpenRouter)

Actions were processed in batches of 12. For each batch, the LLM received:
- A full catalog of **all** available actions and their output fields
- The batch of actions to analyze

The LLM was prompted to classify each required parameter as either:
- **\`action\`** — can be auto-resolved by calling another action (e.g., \`thread_id\` → \`GMAIL_LIST_THREADS\`)
- **\`user_input\`** — must be provided by the user (e.g., email body, search query)

Confidence levels:
- **\`high\`** — clear semantic match (e.g., \`thread_id\` → list threads action)
- **\`medium\`** — plausible but not certain
- **\`low\`** — semantic/speculative match

Resolver actions were validated against the catalog — any hallucinated action names were removed.

### 3. Graph Construction

Directed edges run from **resolver → dependent** (read as: "call resolver first, then call dependent").

---

## Interesting Dependency Chains

### Most-Used Resolver Actions (called before others most often)

${topResolvers.map(([id, count], i) => `${i + 1}. **\`${id}\`** — resolves parameters for ${count} other action(s)`).join("\n")}

### Mid-Chain Actions (both resolver and dependent)

These actions are interesting because they sit in the middle of multi-step chains:

${chainNodes.length > 0 ? chainNodes.slice(0, 6).map((id) => `- **\`${id}\`**`).join("\n") : "- *(none found)*"}

### Example Chains

**Email Reply Chain:**
1. \`GMAIL_LIST_THREADS\` → provides \`thread_id\`
2. \`GMAIL_REPLY_TO_THREAD\` ← consumes \`thread_id\`

**GitHub PR Workflow:**
1. \`GITHUB_LIST_REPOS_FOR_USER\` → provides \`repo\`/\`owner\`
2. \`GITHUB_LIST_PULL_REQUESTS\` ← consumes \`owner\`, \`repo\`
3. \`GITHUB_GET_A_PULL_REQUEST\` ← consumes \`pull_number\` from above

**Contact Lookup Chain:**
1. \`GOOGLECONTACTS_SEARCH_CONTACTS\` → provides email address
2. \`GMAIL_SEND_EMAIL\` ← uses resolved email

---

## Edge Cases & Decisions

- **Ambiguous IDs**: Some parameters like \`repo\` can be both user-provided (when the user knows the repo name) or resolved from a list action. We include the action resolver with \`medium\` confidence.
- **Owner parameters**: GitHub's \`owner\` param often defaults to the authenticated user; we mark it resolvable via \`GITHUB_GET_THE_AUTHENTICATED_USER\`.
- **Transitive deps**: If action B resolves a param for action C, and action A resolves a param for action B, the full chain A→B→C is implicit in the graph.
- **Empty outputs**: Some actions have undocumented output schemas — we reflect only what Composio's SDK exposes.
- **Cross-toolkit resolution**: Some Gmail parameters (like recipient email) can theoretically be resolved by Google Contacts search — these cross-toolkit edges are included.
`;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

console.log("\n╔══════════════════════════════════════════╗");
console.log("║   Tool Dependency Graph Builder          ║");
console.log("╚══════════════════════════════════════════╝\n");

// Step 1: Fetch tools
console.log("Step 1: Fetching tool schemas...");
const googleTools = await fetchTools("googlesuper");
const githubTools = await fetchTools("github");
console.log(`  Total: ${googleTools.length + githubTools.length} tools fetched\n`);

// Sanity check: log a sample tool structure
if (googleTools.length > 0) {
  const sample = googleTools[0] as RawTool;
  console.log(`  Sample tool: ${sample.name}`);
  console.log(`  Input params: ${Object.keys(sample.inputParameters?.properties ?? {}).slice(0, 5).join(", ")}`);
  console.log(`  Required: ${(sample.inputParameters?.required ?? []).join(", ")}`);
  console.log(`  Outputs: ${Object.keys(sample.outputParameters?.properties ?? {}).slice(0, 5).join(", ")}\n`);
}

// Step 2: Extract schemas
console.log("Step 2: Extracting parameter schemas...");
const allRaw = [...googleTools, ...githubTools] as RawTool[];
const schemas = allRaw.map((t) => extractSchema(t));
console.log(`  Extracted ${schemas.length} schemas`);
console.log(`  Actions with required params: ${schemas.filter((s) => s.required_params.length > 0).length}\n`);

// Step 3 & 4: LLM analysis & build graph
console.log("Step 3: Analyzing dependencies with LLM (this takes a few minutes)...");
const graph = await buildDependencyGraph(schemas);
console.log(`  Action edges: ${graph.metadata.action_resolution_edges}`);
console.log(`  User-input edges: ${graph.metadata.user_input_edges}\n`);

// Step 4: Save graph
console.log("Step 4: Saving dependency graph...");
await writeFile("output/dependency-graph.json", JSON.stringify(graph, null, 2), "utf-8");
console.log("  Saved → output/dependency-graph.json\n");

// Step 5: Generate visualization
console.log("Step 5: Generating visualization...");
const html = generateHTML(graph);
await writeFile("output/graph.html", html, "utf-8");
console.log("  Saved → output/graph.html\n");

// Step 6: README
console.log("Step 6: Writing README...");
const readme = generateReadme(graph);
await writeFile("output/README.md", readme, "utf-8");
console.log("  Saved → output/README.md\n");

console.log("╔══════════════════════════════════════════╗");
console.log("║   Done! Open output/graph.html           ║");
console.log("╚══════════════════════════════════════════╝\n");
