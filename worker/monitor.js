// Device monitoring: probe commands, config normalization and sample parsing.
// Collection rides the cron engine: one hidden command job per monitored peer
// runs the probe, CronJobs.finish feeds the output to ingestMonitorSample.

export const MONITOR_INTERVALS = [1, 5, 15, 30, 60];
export const MONITOR_DEFAULTS = {
  enabled: false, intervalMin: 5, peerIds: [],
  thresholds: { cpu: 90, mem: 90, disk: 90 },
  webhookUrl: "", webhookMethod: "POST", cooldownMin: 30,
};

const POSIX_PROBE = "d=$(df -P / | awk 'NR==2{print $5+0}'); awk -v dk=\"$d\" 'BEGIN{f=\"/proc/stat\";while((getline l<f)>0){if(l~/^cpu /){split(l,a);t=a[2]+a[3]+a[4]+a[5]+a[6]+a[7]+a[8];i=a[5]+a[6];break}}close(f);system(\"sleep 1\");while((getline l<f)>0){if(l~/^cpu /){split(l,a);t2=a[2]+a[3]+a[4]+a[5]+a[6]+a[7]+a[8];i2=a[5]+a[6];break}}close(f);cpu=(t2>t)?(t2-t-(i2-i))*100/(t2-t):0;f=\"/proc/meminfo\";mt=ma=0;while((getline l<f)>0){split(l,p);if(p[1]==\"MemTotal:\"){mt=p[2]}if(p[1]==\"MemAvailable:\"){ma=p[2]}if(mt&&ma)break}close(f);mem=mt?(100*(mt-ma)/mt):0;f=\"/proc/loadavg\";getline l<f;split(l,p);l1=p[1];l5=p[2];close(f);f=\"/proc/uptime\";getline l<f;split(l,p);up=p[1];close(f);rx=tx=0;f=\"/proc/net/dev\";while((getline l<f)>0){if(l~/:/){split(l,a,\":\");nm=a[1];gsub(/ /,\"\",nm);if(nm!=\"lo\"){split(a[2],b,\" \");rx+=b[1];tx+=b[9]}}}close(f);printf \"{\\\"cpu\\\":%.1f,\\\"mem\\\":%.1f,\\\"load1\\\":%.2f,\\\"load5\\\":%.2f,\\n\\\"up\\\":%d,\\\"rx\\\":%d,\\\"tx\\\":%d,\\\"disk\\\":%.1f}\\n\",cpu,mem,l1,l5,up,rx,tx,dk}'";
const WINDOWS_PROBE = "powershell -NoProfile -Command \"$p=(Get-CimInstance Win32_Processor|Measure-Object -Property LoadPercentage -Average).Average;$o=Get-CimInstance Win32_OperatingSystem;$m=100-100*$o.FreePhysicalMemory/$o.TotalVisibleMemorySize;$d=Get-CimInstance Win32_LogicalDisk -Filter 'DeviceID=''C:''';$k=100-100*$d.FreeSpace/$d.Size;$u=((Get-Date)-$o.LastBootUpTime).TotalSeconds;Write-Output ('{\\\"cpu\\\":'+[math]::Round($p,1)+',\\\"mem\\\":'+[math]::Round($m,1)+',\\\"disk\\\":'+[math]::Round($k,1)+',\\\"up\\\":'+[int]$u+'}')\"";

export function monitorProbeCommand(platform) {
  return platform === "windows" ? WINDOWS_PROBE : POSIX_PROBE;
}

export function monitorExpression(intervalMin) {
  if (intervalMin === 1) return "* * * * *";
  if (intervalMin === 60) return "0 * * * *";
  return `*/${intervalMin} * * * *`;
}

export function normalizeMonitorConfig(input, prior) {
  const base = { ...MONITOR_DEFAULTS, ...(prior || {}) };
  if (!input || typeof input !== "object") return base;
  const out = { ...base };
  if (typeof input.enabled === "boolean") out.enabled = input.enabled;
  if (MONITOR_INTERVALS.includes(input.intervalMin)) out.intervalMin = input.intervalMin;
  if (Array.isArray(input.peerIds)) out.peerIds = [...new Set(input.peerIds.filter((id) => typeof id === "string" && id && id.length <= 128))].slice(0, 64);
  if (input.thresholds && typeof input.thresholds === "object") {
    out.thresholds = { ...base.thresholds };
    for (const key of ["cpu", "mem", "disk"]) {
      const value = Number(input.thresholds[key]);
      if (Number.isFinite(value)) out.thresholds[key] = Math.min(100, Math.max(1, Math.round(value)));
    }
  }
  if (typeof input.webhookUrl === "string") {
    const url = input.webhookUrl.trim().slice(0, 2048);
    if (url && !/^https?:\/\//i.test(url)) throw new Error("预警回调地址必须是 http(s) 地址");
    out.webhookUrl = url;
  }
  if (["POST", "PUT"].includes(input.webhookMethod)) out.webhookMethod = input.webhookMethod;
  if (input.cooldownMin !== undefined) {
    const value = Number(input.cooldownMin);
    if (Number.isFinite(value)) out.cooldownMin = Math.min(1440, Math.max(0, Math.round(value)));
  }
  return out;
}

// The probe prints one JSON object; tolerate a missing closing brace, the
// object being split across lines by the exec channel, and surrounding noise.
export function parseMonitorOutput(output) {
  const lines = String(output || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    let text = lines[i];
    if (!text.includes("\"cpu\"")) continue;
    // Join only lines that look like JSON continuations (the disk segment of a
    // split print); daemon prompt/marker lines must not corrupt the object.
    for (let j = i + 1; !text.endsWith("}") && j < lines.length && j <= i + 3; j++) {
      if (!/^\s*[,}"]/.test(lines[j])) break;
      text += lines[j];
    }
    if (!text.endsWith("}")) text += "}";
    try {
      const data = JSON.parse(text);
      const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);
      const sample = {
        cpu: num(data.cpu), mem: num(data.mem), disk: num(data.disk),
        load1: num(data.load1), load5: num(data.load5),
        up: num(data.up), rx: num(data.rx), tx: num(data.tx),
      };
      if (sample.cpu === null && sample.mem === null && sample.disk === null) return null;
      return sample;
    } catch { /* keep scanning upward */ }
  }
  return null;
}

export const MONITOR_METRIC_LABELS = { cpu: "CPU", mem: "内存", disk: "磁盘" };
