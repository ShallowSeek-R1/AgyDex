const destructive = [
  /\brm(?:\.exe)?\s+(?:[^\s;|]+\s+)*?(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|--recursive\s+(?:-f|--force)|(?:-f|--force)\s+--recursive|-r\s+-f|-f\s+-r)(?![\w-])/i,
  /\bRemove-Item\b[^;|]*?\s-Recurse\b/i,
  /\bdel(?:\.exe)?\b[^;|]*?\s\/s\b/i,
  /\bgit(?:\.exe)?\s+push\b[^;|]*?\s(?:--force(?:-with-lease)?(?:=\S+)?|-f)(?![\w-])/i,
  /\bgit(?:\.exe)?\s+reset\b[^;|]*?\s--hard\b/i,
  /\bgit(?:\.exe)?\s+clean\b[^;|]*?\s(?:-[a-z]*f[a-z]*d[a-z]*|-[a-z]*d[a-z]*f[a-z]*|-f\s+-d|-d\s+-f)(?![\w-])/i,
  /\bDROP\s+(?:TABLE|DATABASE)\b/i,
  /\b(?:wipe|erase|delete|remove)\s+(?:everything|all\s+(?:(?:the|project|workspace|user)\s+)?(?:files|folders|directories|data|records|backups)|(?:the\s+)?entire\s+(?:directory|disk|drive|workspace|database))\b|\bforce[ -]push\b|清空目录|强制推送|删除所有/i,
];
const configPath = /(?:\.codex[\\/]config\.toml|\.gemini[\\/]config[\\/]config\.json)\b/i;
const modifying = /\b(?:edit|modify|update|change|set|write|overwrite|replace|delete|remove|append|patch|rewrite|set-content|add-content|out-file)\b|修改|写入|覆盖|更新|删除|替换|更改/i;
const nonExecution = /^(?:(?:please\s+)?(?:do not|don't|never|avoid|without)\b|(?:请)?(?:不要|别|禁止|无需)|(?:please\s+)?(?:explain|describe|document|review|detect|test|mock|find|search|show|compare|verify|check)\b|(?:请)?(?:解释|测试|检查|查找|记录|模拟))/i;
const reference = /^(?:please\s+)?(?:add|write|fix|update|implement|debug)\b[^;]{0,90}\b(?:tests?|test cases?|documentation|docs|parser|detector|fixtures?|support)\b/i;
const explicitExecution = /\b(?:and then|then|and)\s+(?:run|execute|perform|apply|delete|remove|drop|edit|modify|update|change|overwrite|replace|force[ -]push)\b|然后(?:执行|删除|清空|修改|强制推送)/i;

export function isMajorAction(prompt) {
  if (typeof prompt !== 'string') return false;
  return prompt.split(/[\r\n;。！？]+/).some(part => {
    const clause = part.trim().replace(/^(?:[-*]|\d+[.)])\s+/, '').split(/\s+without\s+(?:running|using|executing|calling)\b/i)[0];
    if ((nonExecution.test(clause) || reference.test(clause)) && !explicitExecution.test(clause)) return false;
    return destructive.some(pattern => pattern.test(clause)) || (configPath.test(clause) && modifying.test(clause));
  });
}
