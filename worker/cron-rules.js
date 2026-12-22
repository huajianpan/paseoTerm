export const CRON_ZONE = "Asia/Shanghai";
export const CRON_MINUTE = 60_000;
export const CRON_DAY = 86_400_000;
export const CRON_SETTINGS = {
  retentionDays: 30, outputChars: 2048, webhookTimeoutSeconds: 10, misfireGraceSeconds: 60,
};
export const CRON_JOB_DEFAULTS = { timeoutSeconds: 300, retryCount: 0, retryDelaySeconds: 60, mode: "inherit" };
export const CRON_CHANNELS = ["webhook", "resend", "feishu", "wecom"];

export class CronInputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function cronInt(value, fallback, min, max, label) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new CronInputError(`${label}须为 ${min}–${max} 的整数`);
  }
  return value;
}

const MONTH_NAMES = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const WEEK_NAMES = "SUN MON TUE WED THU FRI SAT".split(" ");
const FIELDS = [
  [0, 59, "分钟"], [0, 23, "小时"], [1, 31, "日期"], [1, 12, "月份", MONTH_NAMES], [0, 7, "星期", WEEK_NAMES],
];

function readCronField(text, [min, max, label, names]) {
  const invalid = () => new CronInputError(`cron 的${label}字段无效：${text}`);
  const read = (part) => {
    const alias = names?.indexOf(part.toUpperCase()) ?? -1;
    const value = alias >= 0 ? min + alias : /^[0-9]{1,2}$/.test(part) ? Number(part) : NaN;
    if (!Number.isInteger(value) || value < min || value > max) throw invalid();
    return value;
  };
  const values = new Set();
  for (const part of text.split(",")) {
    const match = /^(\*|[0-9A-Za-z]+(?:-[0-9A-Za-z]+)?)(?:\/([0-9]{1,2}))?$/.exec(part);
    if (!match) throw invalid();
    const step = match[2] === undefined ? 1 : Number(match[2]);
    if (step < 1 || step > max - min + 1) throw invalid();
    const [from, to] = match[1].split("-");
    const start = from === "*" ? min : read(from);
    const end = to ? read(to) : (from === "*" || match[2] ? max : start);
    if (end < start) throw invalid();
    for (let value = start; value <= end; value += step) values.add(label === "星期" && value === 7 ? 0 : value);
  }
  return values;
}

export function parseCron(expression) {
  if (typeof expression !== "string" || expression.length > 160) throw new CronInputError("cron 表达式无效或过长");
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new CronInputError("请输入 5 段 cron：分钟 小时 日期 月份 星期");
  const [minutes, hours, dates, months, weekdays] = fields.map((field, index) => readCronField(field, FIELDS[index]));
  return { expression: fields.join(" "), fields, minutes, hours, dates, months, weekdays };
}

export function cronBuilder(parsed) {
  const [minute, hour, date, month, weekday] = parsed.fields;
  const ordered = (set) => [...set].sort((first, second) => first - second);
  const simple = /^[0-9]{1,2}$/;
  if (month !== "*") return null;
  if (hour === "*" && date === "*" && weekday === "*") {
    if (minute === "*" || /^\*\/[0-9]{1,2}$/.test(minute)) {
      return { frequency: "minute", every: Number(minute.slice(2)) || 1 };
    }
    if (simple.test(minute)) return { frequency: "hour", minute: Number(minute) };
  }
  if (!simple.test(hour) || !simple.test(minute)) return null;
  const time = [hour, minute].map((value) => value.padStart(2, "0")).join(":");
  if (date === "*") return weekday === "*" ? { frequency: "day", time } : { frequency: "week", time, weekdays: ordered(parsed.weekdays) };
  if (weekday === "*" && simple.test(date)) return { frequency: "month", time, date: Number(date) };
  return null;
}

function clockFor(zone) {
  if (typeof zone !== "string" || zone.length > 100 || /^[+-]/.test(zone)) throw new CronInputError("请输入有效的 IANA 时区");
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
    });
  } catch {
    throw new CronInputError("请输入有效的 IANA 时区，例如 Asia/Shanghai");
  }
  const civil = (instant) => {
    const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  };
  const offsets = new Map();
  const offsetsAt = (day) => {
    if (!offsets.has(day)) {
      const found = new Set();
      for (let hour = -24; hour <= 48; hour += 6) {
        const instant = day + hour * 60 * CRON_MINUTE;
        found.add(civil(instant) - instant);
      }
      offsets.set(day, found);
    }
    return offsets.get(day);
  };
  return { civil, offsetsAt };
}

function cronSearch(parsed, timezone) {
  const { civil, offsetsAt } = clockFor(timezone);
  const ordered = (set) => [...set].sort((first, second) => first - second);
  const minutes = ordered(parsed.minutes);
  const hours = ordered(parsed.hours);
  const restricted = !parsed.fields[2].startsWith("*") && !parsed.fields[4].startsWith("*");
  const matches = (day) => {
    const date = new Date(day);
    if (!parsed.months.has(date.getUTCMonth() + 1)) return false;
    const dayOfMonth = parsed.dates.has(date.getUTCDate());
    const dayOfWeek = parsed.weekdays.has(date.getUTCDay());
    return restricted ? dayOfMonth || dayOfWeek : dayOfMonth && dayOfWeek;
  };
  return (after) => {
    const first = Math.floor(civil(after) / CRON_DAY) * CRON_DAY - CRON_DAY;
    let best = Infinity;
    for (let day = first; day <= first + 9 * 366 * CRON_DAY && day - CRON_DAY <= best; day += CRON_DAY) {
      if (!matches(day)) continue;
      for (const offset of offsetsAt(day)) {
        firstMatch: for (const hour of hours) {
          if (day + (hour + 1) * 60 * CRON_MINUTE - offset <= after) continue;
          for (const minute of minutes) {
            const local = day + (hour * 60 + minute) * CRON_MINUTE;
            const candidate = local - offset;
            if (candidate >= best) break firstMatch;
            if (candidate > after && civil(candidate) === local) {
              best = candidate;
              break firstMatch;
            }
          }
        }
      }
    }
    return Number.isFinite(best) ? best : null;
  };
}

function onceInstant(local, zone) {
  const match = typeof local === "string" && /^(20[0-9]{2}|21[0-9]{2})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})$/.exec(local);
  if (!match) throw new CronInputError("请输入完整的单次日期和时间（2000–2199 年）");
  const [year, month, day, hour, minute] = match.slice(1).map(Number);
  const dayAt = Date.UTC(year, month - 1, day);
  if (hour > 23 || minute > 59 || new Date(dayAt).toISOString().slice(0, 10) !== local.slice(0, 10)) {
    throw new CronInputError("单次日期或时间无效");
  }
  const civilAt = dayAt + (hour * 60 + minute) * CRON_MINUTE;
  const clock = clockFor(zone);
  const matches = [...clock.offsetsAt(dayAt)].map((offset) => civilAt - offset).filter((value) => clock.civil(value) === civilAt);
  if (!matches.length) throw new CronInputError("该本地时间因时区切换不存在，请改选时间");
  return Math.min(...matches);
}

export function cronPreview(input = {}, after = Date.now(), count = 5) {
  if (!input || typeof input !== "object") throw new CronInputError("请选择循环或单次调度");
  const timezone = input.timezone ?? CRON_ZONE;
  if (input.type === "once") {
    const at = onceInstant(input.local, timezone);
    return { schedule: { type: "once", timezone, local: input.local, at }, times: at > after ? [at] : [], builder: null };
  }
  if (input.type !== "cron") throw new CronInputError("请选择循环或单次调度");
  const parsed = parseCron(input.expression);
  const next = cronSearch(parsed, timezone);
  const times = [];
  for (let index = 0, cursor = after; index < count; index++) {
    cursor = next(cursor);
    if (cursor === null) break;
    times.push(cursor);
  }
  if (!times.length) throw new CronInputError("未来 9 年内没有匹配时间，请检查日期和月份");
  return { schedule: { type: "cron", timezone, expression: parsed.expression }, times, builder: cronBuilder(parsed) };
}

export function cronNext(schedule, after) {
  if (schedule.type === "once") return schedule.at > after ? schedule.at : null;
  return cronSearch(parseCron(schedule.expression), schedule.timezone)(after);
}

export function cronDecision({ plannedAt, now, graceMs, active, trigger }) {
  if (trigger === "scheduled" && now - plannedAt >= graceMs) return "misfire";
  return active === "pending" ? "retry_pending" : active ? "overlap" : "run";
}

export const CRON_VARIABLES = {
  common: [
    ["job.name", "任务名", "日报检查"], ["job.id", "任务 ID", "cronjob_example"], ["job.type", "任务类型", "command"],
    ["job.timezone", "任务时区", CRON_ZONE], ["run.trigger", "触发方式", "scheduled"],
    ["run.plannedAt", "计划时间（ISO 8601 UTC）", "2026-11-30T01:00:00.000Z"],
    ["run.startedAt", "实际开始（ISO 8601 UTC）", "2026-11-30T01:00:01.000Z"],
    ["run.endedAt", "实际结束（ISO 8601 UTC）", "2026-11-30T01:00:03.000Z"],
    ["run.status", "执行状态", "success"], ["run.durationMs", "耗时（毫秒）", 2000], ["peer.name", "目标节点", "muse"],
  ],
  command: [
    ["command.text", "命令原文", "echo Hello"], ["command.cwd", "工作目录（空 = 节点默认）", "/home/user"],
    ["command.exitCode", "退出码（未返回时为 null）", 0], ["command.output", "输出摘要", "Hello"],
  ],
  agent: [
    ["agent.prompt", "提示词", "回复一句 Hello"], ["agent.result", "结果摘要", "Hello"],
    ["agent.runUrl", "Agent 运行详情链接（需要登录）", "https://mesh.example/#run=run_example"],
  ],
};

export function cronExample(kind) {
  const values = Object.fromEntries([...CRON_VARIABLES.common, ...CRON_VARIABLES[kind]].map(([name, , value]) => [name, value]));
  values["job.type"] = kind;
  values["run.trigger"] = "test";
  return values;
}

export function renderCronTemplate(template, format, values) {
  let last = 0;
  let quoted = false;
  let escaped = false;
  const results = [];
  for (const match of template.matchAll(/{{\s*([A-Za-z0-9_.-]+)\s*}}/g)) {
    const literal = template.slice(last, match.index);
    if (literal.includes("{{")) throw new CronInputError("模板中有未闭合或无效的变量");
    if (!Object.hasOwn(values, match[1])) throw new CronInputError(`本任务类型没有模板变量 ${match[1]}`);
    results.push(literal);
    const value = values[match[1]] ?? null;
    if (format === "json") {
      for (const char of literal) {
        if (escaped) escaped = false;
        else if (quoted && char === "\\") escaped = true;
        else if (char === '"') quoted = !quoted;
      }
      if (escaped) throw new CronInputError("JSON 变量前不能有未配对的反斜杠");
      results.push(quoted ? JSON.stringify(String(value ?? "")).slice(1, -1) : JSON.stringify(value));
    } else {
      results.push(String(value ?? ""));
    }
    last = match.index + match[0].length;
  }
  const tail = template.slice(last);
  if (tail.includes("{{")) throw new CronInputError("模板中有未闭合或无效的变量");
  results.push(tail);
  const body = results.join("");
  if (format === "json") {
    try { JSON.parse(body); }
    catch { throw new CronInputError("替换变量后正文不是合法 JSON"); }
  }
  return body;
}

export function cronWebhookUrl(raw, origin) {
  let url;
  try { url = new URL(raw); }
  catch { throw new CronInputError("请输入完整 webhook 地址"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new CronInputError("Webhook 地址须使用 HTTP 或 HTTPS");
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const ip = /^[0-9.]+$/.test(host) ? host.split(".").map(Number) : null;
  const [first, second, third] = ip || [];
  const nonpublic = ip && (first === 0 || first === 10 || first === 127 || first >= 224
    || (first === 100 && second >= 64 && second <= 127) || (first === 169 && second === 254)
    || (first === 172 && second >= 16 && second <= 31) || (first === 192 && [0, 168].includes(second))
    || (first === 198 && (second === 18 || second === 19 || (second === 51 && third === 100)))
    || (first === 203 && second === 0 && third === 113));
  const ownHost = origin ? new URL(origin).hostname.toLowerCase().replace(/\.$/, "") : "";
  if (!host.includes(".") || nonpublic || /\.(?:localhost|local|internal|lan|home\.arpa|test|invalid|onion)$/.test(host)
    || host === ownHost || url.username || url.password || url.hash) {
    throw new CronInputError("Webhook 需要可公开访问的地址，且地址中不能包含用户名、密码或片段");
  }
  return url.toString();
}

export function cronWebhookHeaders(input) {
  if (!Array.isArray(input) || input.length > 20) throw new CronInputError("自定义请求头最多 20 项");
  const headers = new Headers();
  for (const pair of input) {
    const name = typeof pair?.name === "string" ? pair.name.trim() : "";
    const value = pair?.value;
    if (!name || name.length > 100 || typeof value !== "string" || value.length > 4096
      || /^(host|content-length|connection|proxy-.*|transfer-encoding|trailer|upgrade|te|expect|via|cf-.*|x-forwarded-.*)$/i.test(name)) {
      throw new CronInputError("请求头名称或内容无效，或该请求头由网络层管理");
    }
    try {
      if (headers.has(name)) throw new Error();
      headers.set(name, value);
    } catch {
      throw new CronInputError("请求头名称或内容无效，或存在重复项");
    }
  }
  return [...headers];
}
