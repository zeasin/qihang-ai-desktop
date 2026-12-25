/**
 * 敏感文本脱敏：笔记摘录、邮件正文等喂给 AI 前统一处理凭据信息。
 * - 凭据字段（密码/Token/AppSecret/APIKey/私钥…）整行值打码；
 * - 部署/服务器/账号类文档可开启 aggressive，额外屏蔽裸高熵 token（IP、密钥、数据库口令等）。
 */
export const SENSITIVE_LINE_RE = /(密码|口令|password|passwd|pwd|secret|appsecret|token|api[_-]?key|appkey|access\s*key|accesskey|私钥|密钥|凭证|授权码|验证码)/i;
export const SENSITIVE_DOC_RE = /部署|服务器|账号|密码|密钥|凭证|配置|运维|token|secret/i;

/** 裸凭证 token 启发式：无反引号外字符、非中文、非路径/URL，含数字或特殊符号且长度≥8 */
export function looksLikeSecretToken(s: string): boolean {
  const t = String(s || '').trim();
  if (t.length < 8 || /\s/.test(t)) return false;
  if (/[一-鿿]/.test(t)) return false;
  if (/^https?:\/\//i.test(t)) return false;
  if (/^[A-Za-z]:[\\/]/.test(t) || t.includes('\\') || t.includes('/')) return false;
  return /\d/.test(t) || /[@$!%^&*+=]/.test(t);
}

/** 自由文本内联脱敏（邮件正文/标题用）：只把「密码：xxx」「验证码为 123456」这类值打码，保留其余语义 */
export function redactInline(text: string): string {
  return String(text || '')
    .replace(
      /((?:密码|口令|验证码|授权码|校验码|私钥|密钥|凭证|password|passwd|pwd|secret|appsecret|token|api[_-]?key|appkey|access\s*key)\s*(?:[:：=]|为|是)\s*)[^\s，,。;；、]{1,80}/gi,
      '$1***',
    );
}

/** 文本脱敏：凭据字段值整行打码；aggressive=true 时额外屏蔽裸 token 与 `账号`:`密码` 对 */
export function redactSensitive(text: string, aggressive = false): string {
  return String(text || '').split(/\r?\n/).map((raw) => {
    if (!raw.trim()) return raw;
    let line = raw;
    if (SENSITIVE_LINE_RE.test(line)) {
      const m = line.match(/^(\s*(?:[+*-]\s*)?[^：:=]{0,40}?(?:密码|口令|password|passwd|pwd|secret|appsecret|token|api[_-]?key|appkey|access\s*key|accesskey|私钥|密钥|凭证|授权码|验证码)[^：:=]{0,12}[：:=]\s*)(.+)$/i);
      if (m) return m[1] + '***';
      line = line.replace(/(`[^`]{1,30}`\s*[:：]\s*`)[^`]+(`)/g, '$1***$2');
      line = line.replace(/([：:=]\s*)(\S{6,})/g, '$1***');
      line = line.replace(/(`)([^`]{6,})(`)/g, (mm, a, v, b) => (looksLikeSecretToken(v) ? a + '***' + b : mm));
      return line;
    }
    if (aggressive) {
      // 裸凭证行：整行只有一个高熵 token（如部署文档中逐行列出的密钥/IP/数据库账号）
      const bare = line.trim().replace(/^[+*-]\s*/, '');
      if (looksLikeSecretToken(bare)) return line.replace(bare, '***');
      line = line.replace(/(`)([^`]{8,})(`)/g, (mm, a, v, b) => (looksLikeSecretToken(v) ? a + '***' + b : mm));
      // 形如 `admin`:`BSerp@2025` 的账号密码对
      line = line.replace(/(`[^`]{1,30}`\s*[:：]\s*`)[^`]+(`)/g, '$1***$2');
    }
    return line;
  }).join('\n');
}
