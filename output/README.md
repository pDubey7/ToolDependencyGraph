# Tool Dependency Graph — Methodology & Findings

## Overview

This graph maps dependency relationships between **889 actions** across the `googlesuper`, `github` toolkits, generated on Wed Apr 29 2026.

| Metric | Value |
|--------|-------|
| Total actions | 889 |
| Action-resolution edges | 1155 |
| User-input edges | 589 |
| Total parameter edges | 1744 |

---

## Methodology

### 1. Tool Schema Extraction (Composio API)

All actions were fetched via the Composio SDK (`composio.tools.getRawComposioTools`) with pagination support. Raw schemas were cached locally to avoid re-fetching.

From each action's schema we extract:
- **Required input parameters** — name, type, description
- **Output fields** — what the action returns (from `outputParameters.properties`)

### 2. LLM Dependency Analysis (Claude Sonnet via OpenRouter)

Actions were processed in batches of 12. For each batch, the LLM received:
- A full catalog of **all** available actions and their output fields
- The batch of actions to analyze

The LLM was prompted to classify each required parameter as either:
- **`action`** — can be auto-resolved by calling another action (e.g., `thread_id` → `GMAIL_LIST_THREADS`)
- **`user_input`** — must be provided by the user (e.g., email body, search query)

Confidence levels:
- **`high`** — clear semantic match (e.g., `thread_id` → list threads action)
- **`medium`** — plausible but not certain
- **`low`** — semantic/speculative match

Resolver actions were validated against the catalog — any hallucinated action names were removed.

### 3. Graph Construction

Directed edges run from **resolver → dependent** (read as: "call resolver first, then call dependent").

---

## Interesting Dependency Chains

### Most-Used Resolver Actions (called before others most often)

1. **`Find Repositories`** — resolves parameters for 257 other action(s)
2. **`Get the authenticated user`** — resolves parameters for 252 other action(s)
3. **`Get Viewer via GraphQL`** — resolves parameters for 186 other action(s)
4. **`Get an organization`** — resolves parameters for 97 other action(s)
5. **`Find file`** — resolves parameters for 74 other action(s)
6. **`Get a user`** — resolves parameters for 72 other action(s)
7. **`List repositories accessible via GitHub App installation`** — resolves parameters for 50 other action(s)
8. **`Search Documents`** — resolves parameters for 47 other action(s)

### Mid-Chain Actions (both resolver and dependent)

These actions are interesting because they sit in the middle of multi-step chains:

- **`List ACL Rules`**
- **`Watch ACL Changes`**
- **`Batch get spreadsheet`**
- **`Batch Get Media Items`**
- **`Get Single Calendar by ID`**
- **`Create Audience Export`**

### Example Chains

**Email Reply Chain:**
1. `GMAIL_LIST_THREADS` → provides `thread_id`
2. `GMAIL_REPLY_TO_THREAD` ← consumes `thread_id`

**GitHub PR Workflow:**
1. `GITHUB_LIST_REPOS_FOR_USER` → provides `repo`/`owner`
2. `GITHUB_LIST_PULL_REQUESTS` ← consumes `owner`, `repo`
3. `GITHUB_GET_A_PULL_REQUEST` ← consumes `pull_number` from above

**Contact Lookup Chain:**
1. `GOOGLECONTACTS_SEARCH_CONTACTS` → provides email address
2. `GMAIL_SEND_EMAIL` ← uses resolved email

---

## Edge Cases & Decisions

- **Ambiguous IDs**: Some parameters like `repo` can be both user-provided (when the user knows the repo name) or resolved from a list action. We include the action resolver with `medium` confidence.
- **Owner parameters**: GitHub's `owner` param often defaults to the authenticated user; we mark it resolvable via `GITHUB_GET_THE_AUTHENTICATED_USER`.
- **Transitive deps**: If action B resolves a param for action C, and action A resolves a param for action B, the full chain A→B→C is implicit in the graph.
- **Empty outputs**: Some actions have undocumented output schemas — we reflect only what Composio's SDK exposes.
- **Cross-toolkit resolution**: Some Gmail parameters (like recipient email) can theoretically be resolved by Google Contacts search — these cross-toolkit edges are included.
