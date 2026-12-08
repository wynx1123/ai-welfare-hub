// 纯数据处理：探测成功与可沿用的旧数据分别记录，便于离线验证刷新行为。
const STATUS_FIELDS = ['systemName', 'version', 'registerOpen', 'passwordRegister', 'checkinEnabled', 'loginMethods', 'topupEnabled', 'quotaPerUnit', 'announcements'];
const BOOLEAN_KEYS = ['register_enabled', 'password_register_enabled', 'check_in_enabled', 'checkin_enabled', 'top_up_enabled', 'topup_enabled', 'github_oauth', 'linuxdo_oauth', 'oidc_enabled', 'telegram_oauth', 'email_verification'];
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = (value) => typeof value === 'string' && value.trim().length > 0;

// 可达的 HTML、错误 JSON 和 success:false 都不是有效的面板状态。
export function parseStatusResponse(response) {
  const json = response?.json;
  if (!response?.ok || !isRecord(json)) return null;
  if (Object.hasOwn(json, 'success') && json.success !== true) return null;
  const st = Object.hasOwn(json, 'data') ? json.data : json;
  if (!isRecord(st)) return null;
  const hasStatus = isText(st.system_name) || isText(st.version)
    || BOOLEAN_KEYS.some((key) => typeof st[key] === 'boolean')
    || Number.isFinite(st.quota_per_unit) || Array.isArray(st.announcements);
  if (!hasStatus) return null;

  const loginMethods = [];
  if (st.github_oauth === true) loginMethods.push('GitHub OAuth');
  if (st.linuxdo_oauth === true) loginMethods.push('LinuxDO OAuth');
  if (st.oidc_enabled === true) loginMethods.push('OIDC');
  if (st.telegram_oauth === true) loginMethods.push('Telegram');
  if (st.email_verification === true) loginMethods.push('邮箱验证');
  if (st.password_register_enabled === true || st.register_enabled === true) loginMethods.push('邮箱 + 密码');
  return {
    systemName: isText(st.system_name) ? st.system_name : null,
    version: isText(st.version) ? st.version : null,
    registerOpen: typeof st.register_enabled === 'boolean' ? st.register_enabled : null,
    passwordRegister: typeof st.password_register_enabled === 'boolean' ? st.password_register_enabled : null,
    checkinEnabled: typeof st.check_in_enabled === 'boolean' ? st.check_in_enabled : (typeof st.checkin_enabled === 'boolean' ? st.checkin_enabled : null),
    topupEnabled: typeof st.top_up_enabled === 'boolean' ? st.top_up_enabled : (typeof st.topup_enabled === 'boolean' ? st.topup_enabled : null),
    loginMethods,
    quotaPerUnit: Number.isFinite(st.quota_per_unit) ? st.quota_per_unit : null,
    announcements: Array.isArray(st.announcements)
      ? st.announcements.filter(isRecord).slice(0, 3).map((a) => ({ id: a.id ?? null, date: a.created_at ? String(a.created_at).slice(0, 10) : null, text: String(a.content ?? a.text ?? '').slice(0, 300) }))
      : [],
  };
}

function hasValue(value) {
  if (Array.isArray(value)) return value.length > 0;
  return typeof value === 'boolean' || Number.isFinite(value) || isText(value);
}

// 上次请求失败不等于上次没有数据：连续失败也要保留已有值。
export function mergeStale(prevSite, fresh) {
  const merged = { ...fresh };
  const staleFields = [];
  if (prevSite && !fresh.apiOk) {
    for (const field of STATUS_FIELDS) {
      if (!hasValue(fresh[field]) && hasValue(prevSite[field])) {
        merged[field] = prevSite[field];
        staleFields.push(field);
      }
    }
  }
  if (prevSite && !fresh.pricingOk && !Array.isArray(fresh.models) && Array.isArray(prevSite.models) && prevSite.models.length > 0) {
    merged.models = prevSite.models;
    merged.modelsCount = prevSite.models.length;
    staleFields.push('models');
  }
  merged.staleFields = staleFields;
  merged.dataStale = staleFields.length > 0;
  merged.staleFrom = merged.dataStale ? (prevSite.staleFrom ?? fresh.checkedAt) : null;
  return merged;
}
