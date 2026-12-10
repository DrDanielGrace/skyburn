/* Only allow real https:// URLs into href / window.open. Rejects javascript:,
   data:, vbscript:, protocol-relative and relative strings outright. */
export function safeHttpsUrl(url: string | null | undefined): string | null {
  if (!url || typeof url !== "string") return null;
  const t = url.trim();
  if (t.length === 0 || t.length > 2048) return null;
  try {
    const u = new URL(t);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}
