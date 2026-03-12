const express = require('express');
const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3005;

// --- Salesforce Config ---
const SF_INSTANCE_URL = process.env.SF_INSTANCE_URL || 'https://orgfarm-a2b3896fc3-dev-ed.develop.my.salesforce.com';
const SF_CLIENT_ID = process.env.SF_CLIENT_ID;
const SF_CLIENT_SECRET = process.env.SF_CLIENT_SECRET;

let sfAccessToken = process.env.SF_ACCESS_TOKEN || null;
let sfTokenExpiry = 0;

async function getSfToken() {
    if (sfAccessToken && Date.now() < sfTokenExpiry) {
        return sfAccessToken;
    }
    if (!SF_CLIENT_ID || !SF_CLIENT_SECRET) {
        if (sfAccessToken) return sfAccessToken;
        throw new Error('Salesforce credentials not configured');
    }
    const params = new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: SF_CLIENT_ID,
        client_secret: SF_CLIENT_SECRET
    });
    const resp = await fetch(`${SF_INSTANCE_URL}/services/oauth2/token`, {
        method: 'POST',
        body: params
    });
    const data = await resp.json();
    if (data.error) throw new Error(`SF Auth failed: ${data.error_description}`);
    sfAccessToken = data.access_token;
    sfTokenExpiry = Date.now() + 3500000; // ~58 min
    return sfAccessToken;
}

async function sfQuery(soql) {
    const token = await getSfToken();
    const resp = await fetch(
        `${SF_INSTANCE_URL}/services/data/v62.0/query?q=${encodeURIComponent(soql)}`,
        { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) {
        const err = await resp.text();
        throw new Error(`Salesforce API error (${resp.status}): ${err}`);
    }
    return resp.json();
}

async function sfDescribe(sobject) {
    const token = await getSfToken();
    const resp = await fetch(
        `${SF_INSTANCE_URL}/services/data/v62.0/sobjects/${sobject}/describe`,
        { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) throw new Error(`Salesforce describe error: ${resp.status}`);
    return resp.json();
}

// --- Tool Definitions ---
const TOOLS = [
    {
        name: 'salesforce_query',
        description: 'Execute a SOQL query against Salesforce. Use this to search, filter, and retrieve CRM data like Accounts, Contacts, Opportunities, Leads, and Cases. Example: SELECT Id, Name, Industry FROM Account WHERE Industry = \'Technology\' LIMIT 10',
        inputSchema: {
            type: 'object',
            properties: {
                soql: {
                    type: 'string',
                    description: 'The SOQL query to execute. Standard Salesforce objects: Account, Contact, Opportunity, Lead, Case, Task, Event.'
                }
            },
            required: ['soql']
        }
    },
    {
        name: 'salesforce_list_accounts',
        description: 'List Salesforce Account records. Optionally filter by name or industry.',
        inputSchema: {
            type: 'object',
            properties: {
                search: { type: 'string', description: 'Search term to filter account names (optional)' },
                industry: { type: 'string', description: 'Filter by industry (optional)' },
                limit: { type: 'integer', description: 'Max records to return (default 20)' }
            }
        }
    },
    {
        name: 'salesforce_list_opportunities',
        description: 'List Salesforce Opportunity records. Optionally filter by stage or minimum amount.',
        inputSchema: {
            type: 'object',
            properties: {
                stage: { type: 'string', description: 'Filter by StageName (e.g., Closed Won, Prospecting)' },
                minAmount: { type: 'number', description: 'Minimum Amount filter' },
                limit: { type: 'integer', description: 'Max records to return (default 20)' }
            }
        }
    },
    {
        name: 'salesforce_list_contacts',
        description: 'List Salesforce Contact records. Optionally filter by account name or email domain.',
        inputSchema: {
            type: 'object',
            properties: {
                accountName: { type: 'string', description: 'Filter contacts by Account name' },
                search: { type: 'string', description: 'Search term for contact name' },
                limit: { type: 'integer', description: 'Max records to return (default 20)' }
            }
        }
    },
    {
        name: 'salesforce_describe_object',
        description: 'Get the schema/fields of a Salesforce object. Useful to know what fields are available before querying.',
        inputSchema: {
            type: 'object',
            properties: {
                sobject: { type: 'string', description: 'Salesforce object API name (e.g., Account, Contact, Opportunity)' }
            },
            required: ['sobject']
        }
    }
];

// --- Tool Handlers ---
async function handleTool(name, args) {
    switch (name) {
        case 'salesforce_query': {
            const result = await sfQuery(args.soql);
            const records = result.records.map(r => {
                const { attributes, ...fields } = r;
                return fields;
            });
            return JSON.stringify({ totalSize: result.totalSize, records }, null, 2);
        }
        case 'salesforce_list_accounts': {
            const limit = args.limit || 20;
            let where = [];
            if (args.search) where.push(`Name LIKE '%${args.search.replace(/'/g, "\\'")}%'`);
            if (args.industry) where.push(`Industry = '${args.industry.replace(/'/g, "\\'")}'`);
            const whereClause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
            const soql = `SELECT Id, Name, Industry, Phone, Website, AnnualRevenue FROM Account${whereClause} ORDER BY Name LIMIT ${limit}`;
            const result = await sfQuery(soql);
            return JSON.stringify(result.records.map(r => { const { attributes, ...f } = r; return f; }), null, 2);
        }
        case 'salesforce_list_opportunities': {
            const limit = args.limit || 20;
            let where = [];
            if (args.stage) where.push(`StageName = '${args.stage.replace(/'/g, "\\'")}'`);
            if (args.minAmount) where.push(`Amount >= ${args.minAmount}`);
            const whereClause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
            const soql = `SELECT Id, Name, StageName, Amount, CloseDate, AccountId FROM Opportunity${whereClause} ORDER BY CloseDate DESC LIMIT ${limit}`;
            const result = await sfQuery(soql);
            return JSON.stringify(result.records.map(r => { const { attributes, ...f } = r; return f; }), null, 2);
        }
        case 'salesforce_list_contacts': {
            const limit = args.limit || 20;
            let where = [];
            if (args.accountName) where.push(`Account.Name LIKE '%${args.accountName.replace(/'/g, "\\'")}%'`);
            if (args.search) where.push(`Name LIKE '%${args.search.replace(/'/g, "\\'")}%'`);
            const whereClause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';
            const soql = `SELECT Id, Name, Email, Phone, Title, Account.Name FROM Contact${whereClause} ORDER BY Name LIMIT ${limit}`;
            const result = await sfQuery(soql);
            return JSON.stringify(result.records.map(r => { const { attributes, ...f } = r; return f; }), null, 2);
        }
        case 'salesforce_describe_object': {
            const desc = await sfDescribe(args.sobject);
            const fields = desc.fields.map(f => ({
                name: f.name,
                label: f.label,
                type: f.type,
                nillable: f.nillable
            }));
            return JSON.stringify({ name: desc.name, label: desc.label, fieldCount: fields.length, fields: fields.slice(0, 50) }, null, 2);
        }
        default:
            throw new Error(`Unknown tool: ${name}`);
    }
}

// --- MCP JSON-RPC Endpoint ---
app.post('/', async (req, res) => {
    const { jsonrpc, id, method, params } = req.body;

    if (jsonrpc !== '2.0') {
        return res.json({ jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC version' } });
    }

    try {
        if (method === 'tools/list') {
            return res.json({
                jsonrpc: '2.0',
                id,
                result: { tools: TOOLS }
            });
        }

        if (method === 'tools/call') {
            const toolName = params?.name;
            const toolArgs = params?.arguments || {};

            if (!toolName) {
                return res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Missing tool name' } });
            }

            const tool = TOOLS.find(t => t.name === toolName);
            if (!tool) {
                return res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${toolName}` } });
            }

            const resultText = await handleTool(toolName, toolArgs);
            return res.json({
                jsonrpc: '2.0',
                id,
                result: {
                    content: [{ type: 'text', text: resultText }],
                    isError: false
                }
            });
        }

        return res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });

    } catch (err) {
        console.error(`Error handling ${method}:`, err.message);
        return res.json({
            jsonrpc: '2.0',
            id,
            result: {
                content: [{ type: 'text', text: `Error: ${err.message}` }],
                isError: true
            }
        });
    }
});

// Health check
app.get('/health', (req, res) => res.json({ status: 'ok', tools: TOOLS.length }));

app.listen(PORT, () => {
    console.log(`Cazpian MCP Proxy running on port ${PORT}`);
    console.log(`Tools: ${TOOLS.map(t => t.name).join(', ')}`);
});
