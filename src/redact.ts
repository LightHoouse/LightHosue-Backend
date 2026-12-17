// Removes personal data from UI text before it leaves the recorder.
// Window titles and button labels can contain email addresses (Gmail, Outlook),
// phone or card numbers, Windows user names and access tokens. Labels are only
// needed to find the right control, so these values are replaced with a marker.

const rules: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>'],
  [/\b(?:\d[ -]?){13,19}\b/g, '<number>'],
  [/\+?\d[\d ()-]{7,}\d/g, '<number>'],
  [/\d{6,}/g, '<number>'],
  [/([a-z]:\\users\\)[^\\>"'\r\n]+/gi, '$1<user>'],
  [/\b(?:eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}|(?:sk|pk|ghp|gho|xox[abp])[-_][\w-]{16,}|[A-Za-z0-9_-]{40,})\b/g, '<secret>'],
];

export function redactText(value: string): string {
  // Only complete design labels qualify. A bare #123456 may be a private code.
  if (/^(?:(?:Fill(?: teks| [A-Z])?|Tambah Fill wadah|Hex|Stroke) \u2192 #|Solid color hex: #?)[0-9a-f]{6}$/i.test(value)) return value;
  let text = value;
  for (const [pattern, replacement] of rules) text = text.replace(pattern, replacement);
  return text;
}

const textKeys = new Set(['name', 'title', 'windowTitle', 'automationId', 'className']);

/** Deep copy with every UI text field and label list redacted. Numbers and geometry are untouched. */
export function redactDeep<T>(value: T, key = ''): T {
  if (typeof value === 'string') return (textKeys.has(key) || key === 'visibleNames' ? redactText(value) : value) as T;
  if (Array.isArray(value)) return value.map(item => redactDeep(item, key)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, k);
    return out as T;
  }
  return value;
}
