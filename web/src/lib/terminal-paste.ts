// Agent CLI 的图片附件识别认 bracketed paste 帧
// （ESC[200~ … ESC[201~）里「整个 payload 是单个图片绝对路径」，
// 且文件须在 Agent 所在机器真实存在；~/相对路径/不存在都保持文本。
// 底层统一帧、不做 Agent 分支：Claude Code [Image #N]、Codex [Image #N]
// （本机 0.171 PTY 实测）、OpenCode [Image N]（本机 1.19.5 PTY 实测）、
// CodeBuddy 官方文档拖放/Ctrl+V/路径均可（占位形态未本机验）。
// 共同扩展名 png/jpg/gif/webp；某家独有格式（avif/pdf/bmp）不进底层。
// 另：Claude 开了 blockReadsOutsideWorkingDirectories 时，工作目录外
// 的图片路径也只回退成文本——上传落点因此放在终端 cwd 内
// （见 terminal-page pasteFilesToTerminal）。
// 不能依赖 xterm term.paste()：它只在 modes.bracketedPasteMode 为
// true 时才加帧，会话停放恢复/重附着后 xterm 模式跟踪可能丢失
// （Agent 早已启用 DECSET 2004，但新 xterm 实例没收到），此时
// paste() 发出的是普通打字输入，Agent 的粘贴处理根本看不到，
// 路径就以文本形式留在输入框。图片路径因此显式构造帧直发。
export function bracketedPasteFrame(text: string): string {
  return `\x1b[200~${text}\x1b[201~`;
}

export function isImagePath(path: string): boolean {
  return /\.(?:png|jpe?g|gif|webp)$/i.test(path);
}

// 上传返回路径归一化为绝对路径：~ 展开为设备 home，相对路径拼 home。
export function absoluteRemotePath(path: string, home: string, sep: string): string {
  const trimmed = path.trim();
  if (!trimmed) return trimmed;
  const cleanHome = home.replace(/[\\/]+$/, "");
  if (trimmed === "~") return cleanHome || trimmed;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return cleanHome ? cleanHome + sep + trimmed.slice(2).split(/[\\/]/).join(sep) : trimmed;
  }
  const isAbsolute = trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  if (isAbsolute || !cleanHome) return trimmed;
  return cleanHome + sep + trimmed.split(/[\\/]/).join(sep);
}
