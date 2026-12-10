function isQuestion(method) {
  return method === 'item/tool/requestUserInput' || method === 'tool/requestUserInput';
}

function canApproveSession(params) {
  return Array.isArray(params.availableDecisions) && params.availableDecisions.includes('acceptForSession');
}

export function describeRequest({ method, params }, relatedItem, cwd) {
  if (isQuestion(method)) {
    return { summary: 'Codex 需要你的回答才能继续当前回合。', questions: params.questions ?? [] };
  }

  const reason = params.reason ? '\n原因：' + params.reason : '';
  let summary;
  switch (method) {
    case 'item/commandExecution/requestApproval': {
      const command = params.command ?? relatedItem?.command;
      const { networkApprovalContext, additionalPermissions, availableDecisions } = params;
      summary = 'Codex 请求批准以下操作\n工作区：' + (params.cwd ?? relatedItem?.cwd ?? cwd) +
        (command ? '\n命令：' + command : '') +
        (networkApprovalContext ? '\n网络访问：' + JSON.stringify(networkApprovalContext, null, 2) : '') +
        (additionalPermissions ? '\n额外权限：' + JSON.stringify(additionalPermissions, null, 2) : '') +
        (availableDecisions ? '\n可选操作：' + JSON.stringify(availableDecisions) : '');
      break;
    }
    case 'item/fileChange/requestApproval':
    case 'applyPatchApproval': {
      const files = method === 'applyPatchApproval' ? Object.keys(params.fileChanges ?? {}) :
        relatedItem?.changes?.map(change => change.path).filter(Boolean) ?? [];
      summary = 'Codex 请求修改文件\n工作区：' + cwd +
        (params.grantRoot ? '\n请求授予写入权限的目录：' + params.grantRoot : '') +
        (files.length ? '\n' + files.join('\n') : '');
      break;
    }
    case 'item/permissions/requestApproval':
      summary = 'Codex 请求本回合的额外权限\n工作区：' + (params.cwd ?? cwd) +
        '\n权限：' + JSON.stringify(params.permissions ?? {}, null, 2);
      break;
    case 'execCommandApproval':
      summary = 'Codex 请求执行以下命令\n工作区：' + (params.cwd ?? cwd) +
        '\n命令参数：' + JSON.stringify(params.command);
      break;
    default:
      throw Error('This Codex request type is unsupported.');
  }
  return { summary: summary + reason, decisions: canApproveSession(params)
    ? ['allow', 'allow_session', 'decline'] : ['allow', 'decline'] };
}

export function answerRequest({ method, params }, { decision, answers }) {
  if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null };
  if (isQuestion(method)) {
    if (!answers || typeof answers !== 'object' || Array.isArray(answers)) {
      throw Error('Provide the Codex answers keyed by question ID.');
    }
    return { answers };
  }
  if (!['allow', 'allow_session', 'decline'].includes(decision)) throw Error('Choose allow, allow_session or decline for this Codex approval.');
  const accepted = decision !== 'decline';
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: decision === 'allow_session' && canApproveSession(params) ? 'acceptForSession' : accepted ? 'accept' : 'decline' };
    case 'item/permissions/requestApproval':
      return { permissions: accepted ? params.permissions ?? {} : {}, scope: 'turn' };
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return { decision: accepted ? 'approved' : 'abort' };
    default:
      throw Error('This Codex request type is unsupported.');
  }
}
