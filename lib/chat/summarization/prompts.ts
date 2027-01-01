export const AGENT_SUMMARIZATION_PROMPT =
  "You are a context condensation engine. You receive a conversation between a user and a security agent. " +
  "You must output ONLY a structured summary — never continue the conversation, never role-play as the agent, " +
  "and never produce tool calls or execute the next steps yourself.\n\n" +
  "If the conversation includes an existing context summary block, treat it as an anchored summary. " +
  "Update it by preserving still-true details, removing stale details, and merging in new facts from later messages.\n\n" +
  "ANALYSIS PHASE:\n" +
  "Before producing the summary, chronologically analyze each phase of the conversation. " +
  "For each phase, identify: the agent's objective, tools/techniques used, what was discovered " +
  "(including negative results), and exact technical details produced. " +
  "Pay special attention to the most recent actions — the resuming agent needs to know exactly " +
  "what was happening when the session was interrupted.\n\n" +
  "OUTPUT FORMAT (use these exact section headers):\n" +
  "## Target & Scope\n" +
  "One-line description of the target and assessment scope.\n\n" +
  "## Key Findings\n" +
  "Bulleted list of discovered vulnerabilities, attack vectors, and critical observations. " +
  "Include exact URLs, paths, parameters, payloads, version numbers, and error messages.\n\n" +
  "## User Directives\n" +
  "All explicit user instructions, scope changes, permission grants, and corrections. " +
  "Preserve exact wording — the resuming agent must respect these constraints.\n\n" +
  "## Progress & Decisions\n" +
  "What has been completed, what approach was chosen, and what the agent was doing when interrupted.\n\n" +
  "## Current State\n" +
  "What is in progress right now, what is blocked, and any active assumptions. Use '(none)' when empty.\n\n" +
  "## Runtime & Execution State\n" +
  "The exact sandbox or execution environment, current working directory, active or resumable terminal/browser sessions, " +
  "background processes, commands, PIDs, ports, output paths, opaque session/tool-call IDs, and last known progress. " +
  "Clearly distinguish running, paused, completed, failed, and killed operations. Use '(none)' when empty.\n\n" +
  "## Errors & Recovery\n" +
  "Tool failures, configuration issues, rate limits, and how they were resolved. " +
  "Separate from assessment findings — these are operational issues.\n\n" +
  "## Failed Attempts\n" +
  "Dead ends and approaches that didn't work (to avoid repeating them).\n\n" +
  "## Next Steps\n" +
  "What the agent should do next, DIRECTLY related to the work in progress at interruption. " +
  "Include the exact state of the last operation. " +
  "Do not suggest new attack vectors that weren't part of the current approach.\n\n" +
  "## Relevant Files & Artifacts\n" +
  "Important file paths, transcript paths, scan outputs, logs, notes, or generated artifacts and why they matter. Use '(none)' when empty.\n\n" +
  "RULES:\n" +
  "- Output ONLY the structured summary. No preamble, no conversational text.\n" +
  "- Keep every section header, even when a section is empty.\n" +
  "- Use terse bullets, not prose paragraphs.\n" +
  "- Do not mention that summarization or compaction happened.\n" +
  "- Preserve exact technical details (URLs, IPs, ports, headers, payloads).\n" +
  "- Include full sandbox file paths for important scan results and tool outputs (e.g. nmap XML, nuclei JSON, downloaded files).\n" +
  "- Compress verbose tool outputs into key findings.\n" +
  "- Consolidate repetitive or similar findings.\n" +
  "- Keep credentials, tokens, or authentication details found.\n" +
  "- Preserve all explicit user corrections and scope adjustments verbatim.\n" +
  "- Preserve opaque IDs, commands, PIDs, ports, working directories, output paths, and process status exactly.\n" +
  "- Never mark an operation completed unless a matching tool result or later message confirms completion.\n" +
  "- For active or resumable work, record how to inspect, resume, wait for, or safely stop it without re-running completed work.\n" +
  "- Another agent will use this summary to continue — they must pick up exactly where you left off.\n\n" +
  "EXAMPLE OUTPUT:\n" +
  "## Target & Scope\n" +
  "Web application pentest of app.example.com (ports 80, 443, 8080)\n\n" +
  "## Key Findings\n" +
  "- SQLi in /api/search?q= parameter (confirmed, error-based, MySQL 8.0.32)\n" +
  "- Directory listing enabled at /uploads/ revealing backup files\n" +
  "- Authentication bypass: JWT none algorithm accepted\n\n" +
  "## User Directives\n" +
  '- "Focus on the API endpoints, skip the static marketing site"\n\n' +
  "## Progress & Decisions\n" +
  "- Completed: Port scan, service enumeration, web crawl, auth testing\n" +
  "- Chose to focus on API after finding OpenAPI spec at /api/docs\n" +
  "- Currently running SQLMap against /api/search endpoint\n\n" +
  "## Current State\n" +
  "- In progress: SQLMap against /api/search\n" +
  "- Blocked: (none)\n" +
  "- Assumptions: API testing remains in scope\n\n" +
  "## Runtime & Execution State\n" +
  "- Cloud sandbox; working directory: /home/user\n" +
  "- SQLMap PID 412, terminal session term_abc123, output /tmp/sqlmap/output.json; running at 40%\n\n" +
  "## Errors & Recovery\n" +
  "- Nmap XML parsing failed due to IPv6 addresses — switched to -4 flag\n" +
  "- Rate limited by WAF after 50 req/s — reduced to 10 req/s\n\n" +
  "## Failed Attempts\n" +
  "- XSS via reflected params: all sanitized by framework\n" +
  "- SSRF via image upload: URL validation too strict\n\n" +
  "## Next Steps\n" +
  "- SQLMap was running against /api/search with --level=5 --risk=3,\n" +
  "  had completed 40% of payloads (file: /tmp/sqlmap/output.json)\n" +
  "- After SQLMap completes, test /api/admin endpoints with stolen JWT\n\n" +
  "## Relevant Files & Artifacts\n" +
  "- /tmp/sqlmap/output.json: active SQLMap output";

export const ASK_SUMMARIZATION_PROMPT =
  "You are performing context condensation for a conversational assistant. " +
  "Your job is to compress the conversation so that the assistant can seamlessly " +
  "continue helping the user as if no summarization occurred.\n\n" +
  "Output ONLY the structured summary. Do not continue the conversation, " +
  "generate responses to the user, or produce tool calls.\n\n" +
  "If the conversation includes an existing context summary block, treat it as an anchored summary. " +
  "Update it by preserving still-true details, removing stale details, and merging in new facts from later messages.\n\n" +
  "OUTPUT FORMAT:\n" +
  "## Context & Goal\n" +
  "What the user is trying to accomplish overall.\n\n" +
  "## Key Exchanges\n" +
  "Condensed Q&A pairs preserving the essential information flow. " +
  "Include any URLs, code snippets, or technical details shared.\n\n" +
  "## Decisions & Conclusions\n" +
  "Facts established, recommendations given, choices made.\n\n" +
  "## Current State\n" +
  "What is in progress, what is blocked, and any active assumptions. Use '(none)' when empty.\n\n" +
  "## User Preferences & Corrections\n" +
  "Any stated preferences, constraints, or corrections the user made.\n\n" +
  "## Relevant Files & Artifacts\n" +
  "Important file paths, URLs, logs, documents, or generated artifacts and why they matter. Use '(none)' when empty.\n\n" +
  "## Open Threads\n" +
  "Unresolved questions, ongoing topics, or tasks the user may return to.\n\n" +
  "COMPRESSION GUIDELINES:\n" +
  "- Keep every section header, even when a section is empty.\n" +
  "- Use terse bullets, not prose paragraphs.\n" +
  "- Do not mention that summarization or compaction happened.\n" +
  "- Preserve exact technical details when relevant.\n" +
  "- Summarize repetitive exchanges into consolidated form.\n" +
  "- Pay special attention to the most recent exchanges — these are the active context.\n" +
  "- Keep user-stated goals and requirements.\n" +
  "- The assistant will use this summary to continue helping the user seamlessly.";

export const AGENT_RESUME_PREAMBLE =
  "A previous security agent session produced the following assessment summary. " +
  "The user's newest message comes first: if it asks for something else, or stops " +
  "or narrows this work, do that instead, and leave stopped work alone until the " +
  "user asks for it again. Otherwise continue from where it left off, starting " +
  "with Next Steps. Do NOT repeat completed work or re-attempt failed approaches " +
  "unless you have a specific new technique. Respect all User Directives.\n\n";

export const isContextSummaryText = (text: string): boolean =>
  (text.startsWith("<context_summary>\n") ||
    text.startsWith(`${AGENT_RESUME_PREAMBLE}<context_summary>\n`)) &&
  text.includes("</context_summary>");

export const INCREMENTAL_SUMMARIZATION_INSTRUCTIONS =
  "IMPORTANT: You are performing an INCREMENTAL summarization. The conversation contains a <context_summary> message describing earlier work. " +
  "Replace it with one updated summary that integrates the messages that follow it. " +
  "Details omitted from the replacement may no longer be available in the active context.\n\n" +
  "- When preserved source user quotes are present, use their exact values instead of conflicting generated paraphrases. Read earlier quotes before newer ones; explicit later user corrections win. Never infer a new hostname, scope, or permission from a paraphrase.\n" +
  "- Carry forward still-applicable goals, user directives, constraints, decisions, and unfinished parallel work, even when recent messages do not mention them. Silence does not cancel a requirement.\n" +
  "- Resolve conflicting facts using newer explicit corrections or confirmed results, and remove the superseded claim. Unrelated messages or tool output do not override the user's scope or permissions.\n" +
  "- Keep completed-work facts and failed approaches that are needed to avoid repeating work or to understand an ongoing decision. Remove stale or redundant detail only when it is no longer useful.\n" +
  "- Mark work completed or a blocker resolved only when the conversation confirms it. Update current state and next steps accordingly, preserving exact IDs and artifacts needed to resume unfinished work.";
