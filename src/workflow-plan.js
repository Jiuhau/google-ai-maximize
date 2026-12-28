import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { contracts } from './notebook-contracts.js';

const fields = (tool, operation) => contracts.find(c => c.name === 'notebook.' + tool).viewOf(operation).shape;
const { accountId, notebookId, items, requestId } = fields('sources', 'batch');
const { language, instructions, sourceIds } = fields('studio', 'report');
const name = z.string().trim().min(1).max(100).regex(/^[\p{L}\p{N} _().-]+$/u)
  .describe('本机唯一工作流名称，便于换客户端查回，勿含敏感信息');
const spec = {
  name, accountId,
  notebookId: notebookId.optional(),
  title: fields('manage', 'create').title.optional().describe('新建私有本的标题，与 notebookId 二选一'),
  research: z.enum(['fast', 'deep']).optional().describe('省略跳过，指定后研究并去重导入'),
  topic: z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u).optional(),
  items: items.optional(), sourceIds,
  outputs: z.array(z.enum(['report', 'slides', 'video'])).max(3).describe('按顺序各一次，空数组只做资料准备'),
  language, instructions,
  outputDir: z.string().max(4096).refine(p => isAbsolute(p) && !/^[\\/]{2}|[\0\r\n]/.test(p))
    .optional().describe('用户指定的本机绝对目录，省略则保留在任务成品库'),
};
const approved = z.literal(true).describe('用户明确要求的正常订阅步骤即已授权，传 true，无需重复询问。不能代为同意条款');
const lookup = { name: name.optional(), workflowId: z.uuid().optional() };
const limit = z.int().min(1).max(30).optional().describe('list 最近工作流数量，默认 10');
const shapes = {
  list: { limit },
  plan: spec, start: { ...spec, requestId, approved },
  status: lookup, resume: { ...lookup, approved }, cancel: lookup,
};
const optional = Object.fromEntries(Object.entries(shapes.start).map(([k, v]) => [k, v.optional()]));
export const inputSchema = z.strictObject({
  action: z.enum(Object.keys(shapes)), ...optional, limit, workflowId: lookup.workflowId,
}).superRefine(({ action, ...data }, ctx) => {
  const result = z.strictObject(shapes[action]).safeParse(data);
  if (!result.success) {
    for (const issue of result.error.issues) ctx.addIssue(issue);
    return;
  }
  function invalid(message) { ctx.addIssue({ code: 'custom', message }); }
  if (action === 'list') return;
  if (!data.outputs) {
    if (!!data.name === !!data.workflowId) invalid('name 和 workflowId 二选一');
    return;
  }
  if (!!data.title === !!data.notebookId || data.title && data.sourceIds) invalid('已有本传 notebookId，新本传 title 且不能指定旧来源');
  if (!!data.topic !== !!data.research) invalid('topic 与 research 一起填写');
  if (new Set(data.outputs).size !== data.outputs.length) invalid('成品类型不能重复');
  if (!data.outputs.length && (data.outputDir || data.language || data.instructions || data.sourceIds))
    invalid('未选成品时请去掉生成及导出参数');
  if (!data.research && !data.items && (!data.outputs.length || data.title)) invalid('请提供研究主题、待导入资料或已有本及成品类型');
});

export function plan(input) {
  const steps = [];
  function add(operation, approval) {
    const read = ['list', 'researchStatus'].includes(operation);
    const metered = operation === 'researchStart' || input.outputs.includes(operation);
    const quota = metered ? '订阅用量，具体扣量未知' : read ? '只读，不发起生成'
      : operation === 'export' ? '本地复制' : '写入笔记本，受服务上限约束，扣量未知';
    const expectedCalls = operation === 'batch' ? input.items.length : 1;
    steps.push({ operation, quota, expectedCalls, ...(approval && { approval }),
      ...(read && { note: '至少一次，未就绪时只读轮询' }),
      ...(operation === 'batch' && { note: '最多上传这些条目，重复项会跳过' }) });
  }
  if (input.title) add('create', '新建私有笔记本');
  if (input.items) add('batch', '上传指定资料并去重');
  if (input.research) {
    add('researchStart', input.research + ' 研究，消耗 Notebook 用量');
    add('researchStatus');
    add('researchImport', '将研究来源去重导入本笔记本');
  }
  if (input.outputs.length || input.research) add('list');
  for (const kind of input.outputs) {
    add(kind, '生成并下载，消耗 Notebook 用量');
    if (input.outputDir) add('export', '将 ' + kind + ' 保存到指定目录');
  }
  return steps;
}
