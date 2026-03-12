const express = require('express');
const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3002;

// --- Jira Config (all from env vars) ---
const JIRA_BASE_URL = (process.env.JIRA_BASE_URL || '').replace(/\/$/, '');
const JIRA_EMAIL = process.env.JIRA_EMAIL || '';
const JIRA_API_TOKEN = process.env.JIRA_API_TOKEN || '';

const authHeader = 'Basic ' + Buffer.from(`${JIRA_EMAIL}:${JIRA_API_TOKEN}`).toString('base64');

// --- Jira API Helper ---
async function jiraRequest(method, path, body) {
    const url = `${JIRA_BASE_URL}${path}`;
    const options = {
        method,
        headers: {
            'Authorization': authHeader,
            'Content-Type': 'application/json',
            'Accept': 'application/json',
        },
    };
    if (body) options.body = JSON.stringify(body);

    const resp = await fetch(url, options);
    const text = await resp.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }

    if (!resp.ok) {
        throw new Error(`Jira API error (${resp.status}): ${typeof data === 'object' ? JSON.stringify(data) : data}`);
    }
    return data;
}

// ADF (Atlassian Document Format) to plain text
function adfToText(adf) {
    if (!adf) return '';
    if (typeof adf === 'string') return adf;
    if (!adf.content) return '';
    return adf.content.map(block => {
        if (block.type === 'paragraph' || block.type === 'heading') {
            return (block.content || []).map(c => c.text || '').join('');
        }
        if (block.type === 'bulletList' || block.type === 'orderedList') {
            return (block.content || []).map(li => {
                return '  - ' + (li.content || []).map(p => (p.content || []).map(c => c.text || '').join('')).join('');
            }).join('\n');
        }
        if (block.type === 'codeBlock') {
            return '```\n' + (block.content || []).map(c => c.text || '').join('') + '\n```';
        }
        if (block.content) {
            return (block.content || []).map(c => c.text || '').join('');
        }
        return '';
    }).join('\n');
}

// Plain text to ADF
function textToAdf(text) {
    return {
        type: 'doc',
        version: 1,
        content: text.split('\n').map(line => ({
            type: 'paragraph',
            content: line ? [{ type: 'text', text: line }] : []
        }))
    };
}

// --- Tool Definitions (14 tools) ---
const TOOLS = [
    {
        name: 'jira_list_projects',
        description: 'List all Jira projects accessible to the current user. Returns project key, name, type, and lead.',
        inputSchema: {
            type: 'object',
            properties: {
                maxResults: { type: 'integer', description: 'Max projects to return (default 50)', default: 50 },
            },
        },
    },
    {
        name: 'jira_search_issues',
        description: 'Search Jira issues using JQL. Examples: "project = PROJ AND status = Open", "assignee = currentUser() AND sprint in openSprints()", "priority = High AND created >= -7d"',
        inputSchema: {
            type: 'object',
            properties: {
                jql: { type: 'string', description: 'JQL query string' },
                maxResults: { type: 'integer', description: 'Max results (default 20, max 100)', default: 20 },
                fields: { type: 'string', description: 'Comma-separated fields (default: summary,status,assignee,priority,created,updated)' },
            },
            required: ['jql'],
        },
    },
    {
        name: 'jira_get_issue',
        description: 'Get full details of a Jira issue by key (e.g. PROJ-123). Returns summary, description, status, assignee, priority, labels, comments, and subtasks.',
        inputSchema: {
            type: 'object',
            properties: {
                issueKey: { type: 'string', description: 'Issue key (e.g. "PROJ-123")' },
            },
            required: ['issueKey'],
        },
    },
    {
        name: 'jira_create_issue',
        description: 'Create a new Jira issue. Supports Task, Bug, Story, Epic with description, priority, labels, and assignee.',
        inputSchema: {
            type: 'object',
            properties: {
                projectKey: { type: 'string', description: 'Project key (e.g. "PROJ")' },
                summary: { type: 'string', description: 'Issue title' },
                description: { type: 'string', description: 'Issue description (plain text)' },
                issueType: { type: 'string', description: 'Issue type: Task, Bug, Story, Epic (default: Task)', default: 'Task' },
                priority: { type: 'string', description: 'Priority: Highest, High, Medium, Low, Lowest', default: 'Medium' },
                labels: { type: 'array', items: { type: 'string' }, description: 'Labels to add' },
                assigneeAccountId: { type: 'string', description: 'Assignee account ID (use jira_find_users to get)' },
            },
            required: ['projectKey', 'summary'],
        },
    },
    {
        name: 'jira_update_issue',
        description: 'Update an existing Jira issue. Can update summary, description, priority, labels, and assignee.',
        inputSchema: {
            type: 'object',
            properties: {
                issueKey: { type: 'string', description: 'Issue key (e.g. "PROJ-123")' },
                summary: { type: 'string', description: 'New summary' },
                description: { type: 'string', description: 'New description (plain text)' },
                priority: { type: 'string', description: 'New priority' },
                labels: { type: 'array', items: { type: 'string' }, description: 'Replace labels' },
                assigneeAccountId: { type: 'string', description: 'New assignee account ID' },
            },
            required: ['issueKey'],
        },
    },
    {
        name: 'jira_add_comment',
        description: 'Add a comment to a Jira issue.',
        inputSchema: {
            type: 'object',
            properties: {
                issueKey: { type: 'string', description: 'Issue key (e.g. "PROJ-123")' },
                comment: { type: 'string', description: 'Comment text' },
            },
            required: ['issueKey', 'comment'],
        },
    },
    {
        name: 'jira_get_transitions',
        description: 'Get available status transitions for a Jira issue. Use before transitioning to know valid target statuses.',
        inputSchema: {
            type: 'object',
            properties: {
                issueKey: { type: 'string', description: 'Issue key (e.g. "PROJ-123")' },
            },
            required: ['issueKey'],
        },
    },
    {
        name: 'jira_transition_issue',
        description: 'Move a Jira issue to a new status (e.g. To Do -> In Progress -> Done). Use jira_get_transitions first.',
        inputSchema: {
            type: 'object',
            properties: {
                issueKey: { type: 'string', description: 'Issue key (e.g. "PROJ-123")' },
                transitionId: { type: 'string', description: 'Transition ID (from jira_get_transitions)' },
                comment: { type: 'string', description: 'Optional comment when transitioning' },
            },
            required: ['issueKey', 'transitionId'],
        },
    },
    {
        name: 'jira_assign_issue',
        description: 'Assign or unassign a Jira issue. Use jira_find_users to get the accountId.',
        inputSchema: {
            type: 'object',
            properties: {
                issueKey: { type: 'string', description: 'Issue key (e.g. "PROJ-123")' },
                accountId: { type: 'string', description: 'User accountId (empty to unassign)' },
            },
            required: ['issueKey'],
        },
    },
    {
        name: 'jira_find_users',
        description: 'Search for Jira users by name or email. Returns accountId needed for assignment.',
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Search by display name or email' },
                maxResults: { type: 'integer', description: 'Max results (default 10)', default: 10 },
            },
            required: ['query'],
        },
    },
    {
        name: 'jira_list_boards',
        description: 'List all Jira boards (Scrum/Kanban). Use to find boardId for sprint operations.',
        inputSchema: {
            type: 'object',
            properties: {
                projectKey: { type: 'string', description: 'Filter by project key (optional)' },
                maxResults: { type: 'integer', description: 'Max results (default 20)', default: 20 },
            },
        },
    },
    {
        name: 'jira_list_sprints',
        description: 'List sprints for a Jira board. Shows active, future, and optionally closed sprints.',
        inputSchema: {
            type: 'object',
            properties: {
                boardId: { type: 'integer', description: 'Board ID (use jira_list_boards to find)' },
                state: { type: 'string', description: 'Filter: active, future, closed (default: active,future)', default: 'active,future' },
                maxResults: { type: 'integer', description: 'Max results (default 20)', default: 20 },
            },
            required: ['boardId'],
        },
    },
    {
        name: 'jira_get_sprint_issues',
        description: 'Get all issues in a specific sprint. Great for sprint reviews and standups.',
        inputSchema: {
            type: 'object',
            properties: {
                sprintId: { type: 'integer', description: 'Sprint ID (from jira_list_sprints)' },
                maxResults: { type: 'integer', description: 'Max results (default 50)', default: 50 },
            },
            required: ['sprintId'],
        },
    },
    {
        name: 'jira_get_project_statuses',
        description: 'Get all available statuses for a project. Useful to understand workflow.',
        inputSchema: {
            type: 'object',
            properties: {
                projectKey: { type: 'string', description: 'Project key (e.g. "PROJ")' },
            },
            required: ['projectKey'],
        },
    },
];

// --- Tool Handlers ---
async function handleJiraListProjects(args) {
    const max = args.maxResults || 50;
    const data = await jiraRequest('GET', `/rest/api/3/project/search?maxResults=${max}&orderBy=name`);
    const projects = (data.values || []).map(p => ({
        key: p.key, name: p.name, type: p.projectTypeKey,
        lead: p.lead ? p.lead.displayName : 'N/A',
    }));
    return `Found ${projects.length} projects:\n\n` +
        projects.map(p => `- **${p.key}** - ${p.name} (${p.type}, lead: ${p.lead})`).join('\n');
}

async function handleJiraSearchIssues(args) {
    const max = Math.min(args.maxResults || 20, 100);
    const fields = args.fields
        ? args.fields.split(',').map(f => f.trim())
        : ['summary', 'status', 'assignee', 'priority', 'created', 'updated', 'issuetype'];
    const data = await jiraRequest('POST', '/rest/api/3/search/jql', { jql: args.jql, maxResults: max, fields });
    const issues = (data.issues || []).map(i => {
        const f = i.fields;
        return {
            key: i.key, type: f.issuetype ? f.issuetype.name : '',
            summary: f.summary, status: f.status ? f.status.name : 'Unknown',
            priority: f.priority ? f.priority.name : 'None',
            assignee: f.assignee ? f.assignee.displayName : 'Unassigned',
            updated: f.updated ? f.updated.substring(0, 10) : '',
        };
    });
    if (issues.length === 0) return 'No issues found for the given JQL query.';
    return `Found ${data.total} issues (showing ${issues.length}):\n\n` +
        issues.map(i => `- **${i.key}** [${i.type}] ${i.summary}\n  Status: ${i.status} | Priority: ${i.priority} | Assignee: ${i.assignee} | Updated: ${i.updated}`).join('\n\n');
}

async function handleJiraGetIssue(args) {
    const data = await jiraRequest('GET',
        `/rest/api/3/issue/${args.issueKey}?fields=summary,description,status,assignee,reporter,priority,labels,created,updated,comment,subtasks,issuetype,parent`
    );
    const f = data.fields;
    const description = adfToText(f.description) || 'No description';
    const comments = (f.comment && f.comment.comments) || [];
    const recentComments = comments.slice(-5).map(c => {
        const body = adfToText(c.body);
        const author = c.author ? c.author.displayName : 'Unknown';
        const date = c.created ? c.created.substring(0, 10) : '';
        return `  -- ${author} (${date}): ${body}`;
    });
    const subtasks = (f.subtasks || []).map(s =>
        `  - ${s.key}: ${s.fields.summary} [${s.fields.status.name}]`
    );
    const lines = [
        `**${data.key}**: ${f.summary}`,
        `Type: ${f.issuetype ? f.issuetype.name : 'Unknown'}`,
        `Status: ${f.status ? f.status.name : 'Unknown'}`,
        `Priority: ${f.priority ? f.priority.name : 'None'}`,
        `Assignee: ${f.assignee ? f.assignee.displayName : 'Unassigned'}`,
        `Reporter: ${f.reporter ? f.reporter.displayName : 'Unknown'}`,
        `Labels: ${(f.labels || []).join(', ') || 'None'}`,
        f.parent ? `Parent: ${f.parent.key} - ${f.parent.fields.summary}` : null,
        `Created: ${f.created ? f.created.substring(0, 10) : ''}`,
        `Updated: ${f.updated ? f.updated.substring(0, 10) : ''}`,
        `\nDescription:\n${description}`,
        subtasks.length > 0 ? `\nSubtasks (${subtasks.length}):\n${subtasks.join('\n')}` : null,
        recentComments.length > 0 ? `\nRecent Comments (${recentComments.length}):\n${recentComments.join('\n')}` : '\nNo comments.',
    ];
    return lines.filter(Boolean).join('\n');
}

async function handleJiraCreateIssue(args) {
    const body = {
        fields: {
            project: { key: args.projectKey },
            summary: args.summary,
            issuetype: { name: args.issueType || 'Task' },
        },
    };
    if (args.description) body.fields.description = textToAdf(args.description);
    if (args.priority) body.fields.priority = { name: args.priority };
    if (args.labels) body.fields.labels = args.labels;
    if (args.assigneeAccountId) body.fields.assignee = { accountId: args.assigneeAccountId };
    const data = await jiraRequest('POST', '/rest/api/3/issue', body);
    return `Issue created: **${data.key}**\nURL: ${JIRA_BASE_URL}/browse/${data.key}`;
}

async function handleJiraUpdateIssue(args) {
    const fields = {};
    if (args.summary) fields.summary = args.summary;
    if (args.description) fields.description = textToAdf(args.description);
    if (args.priority) fields.priority = { name: args.priority };
    if (args.labels) fields.labels = args.labels;
    if (args.assigneeAccountId !== undefined) fields.assignee = { accountId: args.assigneeAccountId || null };
    await jiraRequest('PUT', `/rest/api/3/issue/${args.issueKey}`, { fields });
    return `Issue **${args.issueKey}** updated successfully.`;
}

async function handleJiraAddComment(args) {
    await jiraRequest('POST', `/rest/api/3/issue/${args.issueKey}/comment`, { body: textToAdf(args.comment) });
    return `Comment added to **${args.issueKey}** successfully.`;
}

async function handleJiraGetTransitions(args) {
    const data = await jiraRequest('GET', `/rest/api/3/issue/${args.issueKey}/transitions`);
    const transitions = (data.transitions || []).map(t => ({ id: t.id, name: t.name, to: t.to ? t.to.name : 'Unknown' }));
    if (transitions.length === 0) return `No transitions available for **${args.issueKey}**.`;
    return `Available transitions for **${args.issueKey}**:\n\n` +
        transitions.map(t => `- ID: **${t.id}** -- "${t.name}" -> ${t.to}`).join('\n');
}

async function handleJiraTransitionIssue(args) {
    const body = { transition: { id: args.transitionId } };
    if (args.comment) {
        body.update = { comment: [{ add: { body: textToAdf(args.comment) } }] };
    }
    await jiraRequest('POST', `/rest/api/3/issue/${args.issueKey}/transitions`, body);
    return `Issue **${args.issueKey}** transitioned successfully.`;
}

async function handleJiraAssignIssue(args) {
    const accountId = args.accountId || null;
    await jiraRequest('PUT', `/rest/api/3/issue/${args.issueKey}/assignee`, { accountId });
    return accountId ? `Issue **${args.issueKey}** assigned successfully.` : `Issue **${args.issueKey}** unassigned.`;
}

async function handleJiraFindUsers(args) {
    const max = args.maxResults || 10;
    const data = await jiraRequest('GET', `/rest/api/3/user/search?query=${encodeURIComponent(args.query)}&maxResults=${max}`);
    if (!data || data.length === 0) return `No users found for "${args.query}".`;
    return `Found ${data.length} users:\n\n` +
        data.map(u => `- **${u.displayName}** (${u.emailAddress || 'no email'}) -- accountId: ${u.accountId}`).join('\n');
}

async function handleJiraListBoards(args) {
    const max = args.maxResults || 20;
    let url = `/rest/agile/1.0/board?maxResults=${max}`;
    if (args.projectKey) url += `&projectKeyOrId=${args.projectKey}`;
    const data = await jiraRequest('GET', url);
    const boards = (data.values || []).map(b => ({
        id: b.id, name: b.name, type: b.type,
        projectKey: b.location ? b.location.projectKey : 'N/A',
    }));
    if (boards.length === 0) return 'No boards found.';
    return `Found ${boards.length} boards:\n\n` +
        boards.map(b => `- **ID: ${b.id}** -- ${b.name} (${b.type}, project: ${b.projectKey})`).join('\n');
}

async function handleJiraListSprints(args) {
    const max = args.maxResults || 20;
    const state = args.state || 'active,future';
    const data = await jiraRequest('GET', `/rest/agile/1.0/board/${args.boardId}/sprint?state=${state}&maxResults=${max}`);
    const sprints = (data.values || []).map(s => ({
        id: s.id, name: s.name, state: s.state,
        startDate: s.startDate ? s.startDate.substring(0, 10) : 'N/A',
        endDate: s.endDate ? s.endDate.substring(0, 10) : 'N/A',
        goal: s.goal || '',
    }));
    if (sprints.length === 0) return `No sprints found for board ${args.boardId}.`;
    return `Found ${sprints.length} sprints:\n\n` +
        sprints.map(s => `- **ID: ${s.id}** -- ${s.name} [${s.state}]\n  ${s.startDate} -> ${s.endDate}${s.goal ? '\n  Goal: ' + s.goal : ''}`).join('\n\n');
}

async function handleJiraGetSprintIssues(args) {
    const max = args.maxResults || 50;
    const data = await jiraRequest('GET', `/rest/agile/1.0/sprint/${args.sprintId}/issue?maxResults=${max}&fields=summary,status,assignee,priority,issuetype`);
    const issues = (data.issues || []).map(i => {
        const f = i.fields;
        return {
            key: i.key, type: f.issuetype ? f.issuetype.name : '',
            summary: f.summary, status: f.status ? f.status.name : 'Unknown',
            assignee: f.assignee ? f.assignee.displayName : 'Unassigned',
            priority: f.priority ? f.priority.name : 'None',
        };
    });
    if (issues.length === 0) return `No issues found in sprint ${args.sprintId}.`;
    const grouped = {};
    issues.forEach(i => { if (!grouped[i.status]) grouped[i.status] = []; grouped[i.status].push(i); });
    let output = `Sprint issues (${issues.length} total):\n`;
    for (const [status, items] of Object.entries(grouped)) {
        output += `\n**${status}** (${items.length}):\n`;
        output += items.map(i => `  - ${i.key} [${i.type}] ${i.summary} -- ${i.assignee}`).join('\n');
        output += '\n';
    }
    return output;
}

async function handleJiraGetProjectStatuses(args) {
    const data = await jiraRequest('GET', `/rest/api/3/project/${args.projectKey}/statuses`);
    if (!data || data.length === 0) return `No statuses found for project ${args.projectKey}.`;
    let output = `Statuses for project **${args.projectKey}**:\n`;
    data.forEach(issueType => {
        output += `\n**${issueType.name}**:\n`;
        output += (issueType.statuses || []).map(s => `  - ${s.name} (${s.statusCategory.name})`).join('\n');
        output += '\n';
    });
    return output;
}

// --- Tool Handler Map ---
const TOOL_HANDLERS = {
    jira_list_projects: handleJiraListProjects,
    jira_search_issues: handleJiraSearchIssues,
    jira_get_issue: handleJiraGetIssue,
    jira_create_issue: handleJiraCreateIssue,
    jira_update_issue: handleJiraUpdateIssue,
    jira_add_comment: handleJiraAddComment,
    jira_get_transitions: handleJiraGetTransitions,
    jira_transition_issue: handleJiraTransitionIssue,
    jira_assign_issue: handleJiraAssignIssue,
    jira_find_users: handleJiraFindUsers,
    jira_list_boards: handleJiraListBoards,
    jira_list_sprints: handleJiraListSprints,
    jira_get_sprint_issues: handleJiraGetSprintIssues,
    jira_get_project_statuses: handleJiraGetProjectStatuses,
};

// --- MCP JSON-RPC Endpoint ---
app.post('/', async (req, res) => {
    const { jsonrpc, id, method, params } = req.body;
    if (jsonrpc !== '2.0') {
        return res.json({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC version' } });
    }
    try {
        if (method === 'initialize') {
            return res.json({
                jsonrpc: '2.0', id,
                result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'jira-mcp-server', version: '2.0.0' } }
            });
        }
        if (method === 'tools/list') {
            return res.json({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        }
        if (method === 'tools/call') {
            const toolName = params && params.name;
            const toolArgs = (params && params.arguments) || {};
            const handler = TOOL_HANDLERS[toolName];
            if (!handler) {
                return res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${toolName}` } });
            }
            console.log(`[MCP] Executing: ${toolName}`, JSON.stringify(toolArgs).substring(0, 200));
            const resultText = await handler(toolArgs);
            console.log(`[MCP] Done: ${toolName} (${resultText.length} chars)`);
            return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: resultText }], isError: false } });
        }
        return res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    } catch (err) {
        console.error(`[MCP] Error in ${method}:`, err.message);
        return res.json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true } });
    }
});

// Health check
app.get('/health', (req, res) => res.json({ status: 'ok', server: 'jira-mcp-server', version: '2.0.0', tools: TOOLS.length }));
app.get('/', (req, res) => res.json({ status: 'ok', server: 'jira-mcp-server', version: '2.0.0', tools: TOOLS.length }));

app.listen(PORT, () => {
    console.log(`\n  Jira MCP Server v2.0.0`);
    console.log(`  Port: ${PORT}`);
    console.log(`  Jira: ${JIRA_BASE_URL}`);
    console.log(`  Tools: ${TOOLS.length}`);
    console.log(`  ${TOOLS.map(t => t.name).join(', ')}\n`);
});
