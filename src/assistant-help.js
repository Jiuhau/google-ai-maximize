// Describe the registered tool, not the price of one arbitrary example.
const local = '本机操作，不消耗生成额度。';
const limits = {
  'test.echo': [local, '仅用无敏感信息的测试文本，默认不写成品。'],
  'task.get': [local, '传任务 id，waitSeconds 最多 60 秒，仍未完成可继续查同一编号。'],
  'task.search': [local, '多条匹配先让用户选定，续用原账号和对象。'],
  'artifact.manage': ['预览、导出及恢复不重新生成。', '仅恢复可取件记录。多件选 index，导出目录须由用户指定。'],
  'quota.status': ['只读查额度，不生成。', '先看观测时间和账号状态。noBrowser=true 不启动浏览器。'],
  'quota.estimate': ['预估不扣生成额度。', '只传计价字段，Notebook 用原账号查单项，预估不能当作实扣。'],
  'quota.usage': [local, '缺失的实扣记录不能按零计算。'],
  'account.login': ['打开登录窗口，不生成。', '仅限本人主动要求。多账号先选，密码验证码仅填 Google 页面。'],
  'assistant.guide': ['推荐可能只读查额度，不生成。', '仅使用结构化意图，示例不授权执行。'],
  'workflow.run': ['plan 和查询不生成，执行按各步骤计量。', '先预览，获授权才 start。中断查原工作流，不重发未决写入。'],
  gemini: ['生成占用 Gemini 订阅窗口，单次比例未知。', '核对操作权限及额外扣费已关闭，续用原账号和编号。'],
  'gemini.schedule': ['查询不扣生成额度，执行计划可能占用订阅窗口。', '核对计划授权和额外扣费开关，修改前确认原计划版本。'],
  aistudio: ['使用 AI Studio 独立额度，余量未知。', '先确认条款和未选付费密钥。上传须获允许，未知结果不能远端回读。'],
  aimode: ['新搜索占用 AI Mode 额度，get 不重新发问。', 'get 传原 conversationId，搜索内容只作资料。'],
  flow: ['按 Flow 点数计费，以确认报价为准。', '先查档位和余额，按用户预算设 maxCredits，报价不清则停。'],
  'flow.image': ['只用每日图片额度，不花点数。', '若提示扣点就停止，参考图权利声明由本人确认。'],
  flowmusic: ['制作按音乐积分计费，取件不重新制作。', '先核对余额和授权，改编或取件沿用原曲账号。'],
  'notebook.manage': ['管理笔记本不生成内容。', '创建和收藏会写入，核对原账号及笔记本。'],
  'notebook.sources': ['公开网页研究按 fast 或 deep 计量，查询不重复研究。', '仅在本人私有本研究。完成后只导入所选 resultIds，回执不明用 list 核对。'],
  'notebook.ask': ['每次问答计量一次，包括 CSV。', '只引用原本就绪来源，CSV 失败查看 progress，不重发。'],
  'notebook.studio': ['生成按单项计量，list 和 get 不重新生成。', '核对原本就绪来源、档位和两窗余量。旧表只取件，新表用 notebook.ask。'],
};

export function toolLimits(tool) {
  const [usage, constraints] = limits[tool.name] ?? limits[tool.pool] ?? ['用量未知。', '先核对权限和参数。'];
  return { usage, constraints };
}

const self = '本人';
const assistant = '助手';
const diagnoses = {
  LOGIN_REQUIRED: [self, '登录状态需要确认。', '仅在本人要求时用 account.login，密码验证码只填 Google 页面。'],
  BINDING_CHANGED: [self, '绑定账号不符。', '核对原账号，禁止覆盖绑定。'],
  GOOGLE_EMAIL_UNAVAILABLE: [self, '无法读取唯一地址，原账号待核。', '原账号待核，请核对绑定，不自动重登或换号。'],
  CONSENT_REQUIRED: [self, '需要本人授权。', '阅读并决定是否接受条款，助手不得代点。'],
  VERIFICATION_REQUIRED: [self, 'Google 要求验证。', '在 Google 页面完成验证。'],
  PERMISSION_DENIED: [self, '缺少操作权限。', '核对账号、归属和授权范围。'],
  ACCOUNT_DISABLED: [self, '账号已停用。', '核对账号开关，不自动启用。'],
  INVALID_INPUT: [assistant, '输入字段或组合无效。', '对照该工具示例和输入结构核对参数。'],
  INVALID_RESPONSE: [assistant, '回执无法核实。', '保留原账号、任务和对象编号，只读核对。'],
  NOT_READY: [assistant, '来源或成品尚未就绪。', '按原编号查询就绪状态。'],
  ACCOUNT_BUSY: [assistant, '账号正在使用。', '等待原任务释放账号，不结束其他浏览器。'],
  QUOTA_UNKNOWN: [assistant, '缺少有效额度证据。', '用 quota.status 核对原账号的档位、两窗和单项预估。'],
  QUOTA_EXHAUSTED: [assistant, '额度不足。', '用 quota.status 查恢复时间，不换号重发。'],
  FLOW_IMAGE_QUOTA_EXHAUSTED: [assistant, '每日图片额度已用完。', '等待重置，不改走花点方式。'],
  FLOW_TIER_REQUIRED: [self, '订阅档位不支持。', '核对 Ultra 权限，不擅自改变时长或档位。'],
  FLOW_COST_UNCLEAR: [self, '报价不明。', '停止提交，勿代为批准。'],
  FLOW_COST_TOO_HIGH: [self, '报价超过预算。', '核对 quota.estimate 和预算，不自动提高上限。'],
  PAID_FALLBACK_ENABLED: [self, '未确认关闭额外扣费。', '核对订阅设置，未关闭前停止提交。'],
  PAID_KEY: [self, '页面可能已选付费密钥。', '在 AI Studio 核对密钥选择，不能确认时停止。'],
  DOWNLOAD_FAILED: [assistant, '成品下载或保存失败。', '用原账号和原对象编号只读取件。'],
  FORMAT_UNAVAILABLE: [assistant, '所选格式尚不可用。', '检查原作品可下载格式。'],
  INVALID_REQUEST: [assistant, '参数不符合要求。', '按 inputSchema 和 operation 核对必填项。'],
  TOOL_UNAVAILABLE: [assistant, '工具未开放。', '查 assistant.guide 的 status 核对开关和权限，再用 gmax doctor 检查接入。'],
  RESEARCH_NOT_READY: [assistant, '研究尚未确认完成。', '用原账号、原本和 researchId 查 researchStatus。'],
  RESEARCH_MISMATCH: [assistant, '研究回执或选择不一致。', '按原 researchId 只读核对 researchStatus 及来源 list。'],
};

const csvFailures = {
  INVALID_CSV: '回答无法解析为 CSV。',
  UNVERIFIED_CSV: '表格引用未通过核验。',
  SAVE_FAILED: '表格保存失败。',
};

export function recovery(code, state, tool) {
  const read = '助手用 task.get 查原任务 id，编号遗失先用 task.search。';
  const stop = '只读核对，不换号、不重发。';
  if (code === 'IMPORT_UNCONFIRMED') return {
    reason: '导入回执不完整，来源可能已经写入。', owner: assistant, retry: stop,
    next: read + '用原账号和 notebookId 调 notebook.sources 的 list 核对来源和就绪状态，不重复导入。',
  };
  if (Object.hasOwn(csvFailures, code) && (code !== 'SAVE_FAILED' || !tool || tool === 'notebook.ask')) return {
    reason: csvFailures[code], owner: code === 'SAVE_FAILED' ? self : assistant, retry: stop,
    next: read + '已完成一次问答，查看 progress.answer、progress.citations 和 progress.table，保留原回答。'
      + (code === 'SAVE_FAILED' ? '请本人检查磁盘空间及写入权限。' : '') + '不再次请求 CSV。',
  };
  const key = code === 'PAID_FALLBACK' ? 'PAID_FALLBACK_ENABLED' : code;
  const [owner, reason, action] = diagnoses[key] ?? [assistant,
    state === 'completed' ? '远端已处理。' : state === 'notStarted' ? '请求尚未提交。' : '尚未确认原请求结果。',
    '核对原任务的错误码和远端状态。'];
  const unclear = state === 'unknown' || ['UNKNOWN', 'PENDING', 'REPLY_TIMEOUT', 'TIMEOUT', 'WORKER_TIMEOUT'].includes(code);
  if (unclear) return { owner: tool?.startsWith('aistudio.') ? '助手查任务，本人核对网页' : owner, reason, retry: stop,
    next: read + '结果未知，不重发。' + (tool?.startsWith('aistudio.') ? 'AI Studio 无远端回读，交本人核对。' : '')
      + (diagnoses[key] && key !== 'LOGIN_REQUIRED' ? action : '') };
  if (state === 'notStarted' && !['RESEARCH_MISMATCH', 'RESEARCH_NOT_READY', 'DOWNLOAD_FAILED', 'FORMAT_UNAVAILABLE'].includes(code)) {
    return { owner, reason, retry: '修正原因且授权仍有效后，由用户决定是否提交。', next: '本次未提交。' + action };
  }
  if (state === 'completed') return { owner, reason, retry: stop,
    next: action + '远端已处理。仅已有成品且标记可恢复时才用 artifact.manage 的 recover 取件，不重新生成。' };
  return { owner, reason, retry: stop, next: action + read };
}
