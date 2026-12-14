const ROUND_ID_MAX_LENGTH = 64;
const ROUND_ID_PATTERN = /^(?:[0-9]{1,4}|[A-Za-z][A-Za-z0-9_-]{0,63}|[0-9]+[A-Za-z_-][A-Za-z0-9_-]*)$/;

/** 只接受字符串和有限数字，转字符串并去首尾空白，其余返回空串。 */
function normalizeRoundIdInput(value) {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value).trim();
  return "";
}

/**
 * 业务编号规范化：空值返回 null；仅无签名场景下单个 ASCII 数字左补 0；
 * 其余文本原样保留（不去前导零、不转数字、不改大小写）。
 */
function normalizeRoundId(value, { preserveSingleDigit = false } = {}) {
  const text = normalizeRoundIdInput(value);
  if (!text) return null;
  if (!preserveSingleDigit && /^[0-9]$/.test(text)) return "0" + text;
  return text;
}

function isValidRoundId(value) {
  const text = normalizeRoundIdInput(value);
  return text.length > 0
    && text.length <= ROUND_ID_MAX_LENGTH
    && ROUND_ID_PATTERN.test(text);
}

module.exports = {
  ROUND_ID_MAX_LENGTH,
  ROUND_ID_PATTERN,
  normalizeRoundIdInput,
  normalizeRoundId,
  isValidRoundId,
};
