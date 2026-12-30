// CNY per million tokens, https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// Show a range where the holiday schedule or cache split is unknown.
const prices = { 'deepseek-flash': [0.02, 1, 4], 'deepseek-v4-pro': [0.15, 4.5, 13.5] };
const count = n => Number.isSafeInteger(n) && n >= 0;
export function updateMeter() {
  let low = 0, high = 0, pending = 0, tokens = 0;
  return {
    begin(model, time = Date.now()) {
      pending++;
      const local = new Date(time + 8 * 3600000), hour = local.getUTCHours();
      const peak = local.getUTCDay() % 6 !== 0 && (hour >= 9 && hour < 12 || hour >= 14 && hour < 18);
      let received = false;
      return usage => {
        const rates = prices[model], input = usage?.prompt_tokens, output = usage?.completion_tokens;
        if (!Array.isArray(rates) || !count(input) || !count(output)) return;
        if (!received) pending--;
        received = true;
        tokens += input + output;
        const hit = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens;
        const known = count(hit) && hit <= input;
        const fee = cached => (cached * rates[0] + (input - cached) * rates[1] + output * rates[2]) / 1e6;
        low += fee(known ? hit : input);
        high += fee(known ? hit : 0) * (peak ? 2 : 1);
      };
    },
    summary() {
      const yuan = n => '¥' + n.toFixed(6);
      return '本次更新及修复 DeepSeek ' + (pending && !tokens ? '用量未返回，费用未知。' :
        tokens + ' tokens，估算 ' + yuan(low) + (yuan(high) !== yuan(low) ? '–' + yuan(high) : '') +
        (pending ? '（部分用量未返回）' : '') + '。');
    }
  };
}
