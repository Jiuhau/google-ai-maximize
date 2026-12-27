import { loginSchema } from './login-tool.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';

export function loginPrompt(params) {
  const parsed = loginSchema.safeParse(params.arguments ?? {});
  if (params.name !== 'login' || !parsed.success) {
    throw new McpError(ErrorCode.InvalidParams, 'login 只收可选的本机账号名 accountId，请勿附带密码或验证码。');
  }
  const account = parsed.data.accountId ? '，accountId 为「' + parsed.data.accountId + '」' : '';
  return { messages: [{ role: 'user', content: { type: 'text',
    text: '我要登录 Google AI Maximize，请现在调用 google_ai_maximize 的 account_login（account.login）一次' + account + '，告诉我如何在本机完成登录。不要询问或接收密码和验证码。',
  } }] };
}

export function createMcpHandler({ listTools, submit, getTask, queries }) {
  return async function handleMcp(req, res, body) {
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Method not allowed' },
        id: null,
      }));
      return;
    }

    const server = new Server(
      { name: 'google-ai-maximize', version: '0.1.0' },
      { instructions: '仅在用户明确要求登录时调用 account_login，多个账号先询问选择。密码、验证码只在 Google 页面输入。'
        + '指定账号可用本机中文名或原 ID。日常按工具参数调用，大任务先用 quota_status 查额度。'
        + '先提交一次取得任务 id，再用 task_get 和 waitSeconds 等待取件。同一请求沿用 requestId，不要换编号重发。超时或结果未知只查询，不换号重发。'
        + '遇验证、条款或付费提示请停下并交给本人处理。',
        capabilities: { tools: {}, resources: {}, prompts: {} } },
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    server.setRequestHandler(ListPromptsRequestSchema, () => ({
      prompts: [{ name: 'login', description: '在本机打开 Google 登录窗口',
        arguments: [{ name: 'accountId', description: '本机中文名或原 ID', required: false }] }],
    }));
    server.setRequestHandler(GetPromptRequestSchema, ({ params }) => loginPrompt(params));

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const listed = await listTools();
      return {
        _meta: {
          'gam/replayOnly': true,
          ...(listed.probePending === true ? { 'gam/probePending': true } : {}),
        },
        tools: [
          ...listed.map(({ name, description, inputSchema }) =>
            ({ name, description: description + (queries?.resultHint ?? ''), inputSchema })),
          ...(queries?.tools ?? []),
        ].map(({ name, description, inputSchema, annotations }) => ({
          name,
          description,
          inputSchema: z.toJSONSchema(inputSchema, { io: 'input' }),
          ...(annotations && { annotations }),
        })),
      };
    });

    server.setRequestHandler(CallToolRequestSchema, async ({ params }, { requestId }) => {
      if (params.task) {
        throw new McpError(ErrorCode.InvalidParams, 'MCP task augmentation is unavailable');
      }
      // Lookups answer by themselves and never become a task.
      const query = queries?.tools.find(tool => tool.name === params.name);
      if (query) {
        const gone = new AbortController();
        res.once('close', () => gone.abort());
        return query.call(params.arguments ?? {}, gone.signal, requestId);
      }
      try {
        // Admission must resolve retries before consulting the live catalog.
        const task = await submit(params.name, params.arguments ?? {}, {
          replayOnly: params._meta?.['gam/replayOnly'] === true,
        });
        return { content: [{ type: 'text', text: JSON.stringify(task) }] };
      } catch (error) {
        if (error?.statusCode === 404 && !error.explain) {
          throw new McpError(ErrorCode.InvalidParams, 'Tool unavailable: ' + params.name);
        }
        if (error?.explain || error?.statusCode === 400) {
          throw new McpError(ErrorCode.InvalidParams, error.message);
        }
        return {
          isError: true,
          content: [{ type: 'text', text: error?.statusCode ? error.message : 'Task submission failed' }],
        };
      }
    });

    server.setRequestHandler(ListResourcesRequestSchema, () => ({ resources: [] }));
    server.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({
      resourceTemplates: [{
        name: 'task',
        uriTemplate: 'tasks:///{id}',
        mimeType: 'application/json',
      }],
    }));
    server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
      const match = /^tasks:\/\/\/([^/?#]+)$/.exec(params.uri);
      let id;
      try {
        id = match && decodeURIComponent(match[1]);
      } catch {
        throw new McpError(ErrorCode.InvalidParams, 'Invalid task URI');
      }
      if (!id) {
        throw new McpError(ErrorCode.InvalidParams, 'Invalid task URI');
      }

      const task = await getTask(id);
      if (task == null) {
        throw new McpError(-32002, 'Task not found', { uri: params.uri });
      }
      return {
        contents: [{
          uri: params.uri,
          mimeType: 'application/json',
          text: JSON.stringify(task),
        }],
      };
    });

    try {
      await server.connect(transport);
      // JSON response mode completes the response before the request handler returns.
      await transport.handleRequest(req, res, body);
    } finally {
      await server.close();
    }
  };
}
