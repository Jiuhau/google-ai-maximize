// Why a call to an available tool was refused. Only schema-defined names and
// values are quoted; submitted values never are.
const fieldName = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

export function operationsOf(schema) {
  return schema?.shape?.operation?.options ?? [];
}

export function describeIssues(issues, input) {
  const lines = issues.map(issue => {
    if (issue.code === 'unrecognized_keys') {
      const prefix = issue.path.map(part => part + '.').join('');
      const names = issue.keys.filter(key => fieldName.test(key)).map(key => prefix + key);
      return names.length ? '不接受字段 ' + names.join('/') : '含有不接受的字段';
    }
    const field = issue.path.join('.') || '参数';
    const value = issue.path.reduce((part, key) => part?.[key], input);
    if (value === undefined && issue.code !== 'custom') return '缺少必填字段 ' + field;
    if (issue.code === 'invalid_value') return field + ' 只能是 ' + issue.values.join('/');
    if (issue.code === 'custom') return field + '：' + issue.message;
    return field + ' 的类型或格式不对';
  });
  return [...new Set(lines)].slice(0, 5).join('；');
}

// `explain` tells the MCP adapter to show the message rather than its generic 404 text.
export function refusal(statusCode, message) {
  return Object.assign(new Error(message + '（未提交，remoteState=notStarted）'),
    { statusCode, remoteState: 'notStarted', explain: true });
}

const idField = /(?:Ids?|^cursor)$/;

// Admission 404s: the tool is there, but something the input points at is not.
export function missingTarget(name, input) {
  const fields = Object.keys(input).filter(key => key !== 'requestId' && idField.test(key));
  return refusal(404, name + ' ' + input.operation + ' 找不到参数指向的记录：请核对 ' + (fields.join('/') || '参数')
    + '。它须是本服务先前结果返回的 ID，且属于所指定的账号');
}
