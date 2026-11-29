// Minimal YAML subset for Ginflow's own files (frontmatter, workflow.yaml): block maps, block sequences
// (of scalars or maps), flow sequences `[a, b]`, quoted/plain scalars, `#` comments. Anything else throws.

const isSeqItem = (text) => text === '-' || text.startsWith('- ');

function stripComment(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i);
  }
  return raw;
}

function parseScalar(s) {
  const t = s.trim();
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) return t.slice(1, -1);
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~' || t === '') return null;
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return t;
}

function parseFlowSequence(s) {
  const inner = s.slice(1, -1);
  const parts = [];
  let current = '';
  let quote = null;
  for (const c of inner) {
    if (quote) {
      if (c === quote) quote = null;
      current += c;
    } else if (c === '"' || c === "'") {
      quote = c;
      current += c;
    } else if (c === ',') {
      parts.push(current);
      current = '';
    } else current += c;
  }
  if (current.trim() !== '') parts.push(current);
  return parts.map(parseScalar);
}

function parseValue(s) {
  const t = s.trim();
  if (t.startsWith('[')) {
    if (!t.endsWith(']')) throw new Error(`unterminated flow sequence: ${t}`);
    return parseFlowSequence(t);
  }
  if (t.startsWith('{') || t.startsWith('|') || t.startsWith('>') || t.startsWith('&') || t.startsWith('*')) {
    throw new Error(`unsupported YAML construct: ${t}`);
  }
  return parseScalar(t);
}

export function parseYaml(text) {
  const lines = [];
  for (const raw of text.split(/\r?\n/)) {
    const stripped = stripComment(raw).trimEnd();
    if (stripped.trim() === '') continue;
    if (/^\t/.test(stripped)) throw new Error('tabs are not allowed for indentation');
    lines.push({ indent: stripped.length - stripped.trimStart().length, text: stripped.trim() });
  }
  if (lines.length === 0) return {};
  let pos = 0;

  const child = (indent) => {
    const next = lines[pos];
    if (next && (next.indent > indent || (next.indent === indent && isSeqItem(next.text)))) return parseNode(next.indent);
    return null;
  };

  function parseNode(indent) {
    return isSeqItem(lines[pos].text) ? parseSeq(indent) : parseMap(indent);
  }

  function parseMap(indent) {
    const result = {};
    while (pos < lines.length && lines[pos].indent === indent && !isSeqItem(lines[pos].text)) {
      const m = lines[pos].text.match(/^("[^"]*"|'[^']*'|[^:\s][^:]*?)\s*:(?:\s+(.*))?$/);
      if (!m) throw new Error(`cannot parse line: ${lines[pos].text}`);
      pos++;
      const key = parseScalar(m[1]);
      result[key] = m[2] === undefined || m[2] === '' ? child(indent) : parseValue(m[2]);
    }
    if (pos < lines.length && lines[pos].indent > indent) throw new Error(`bad indentation at: ${lines[pos].text}`);
    return result;
  }

  function parseSeq(indent) {
    const items = [];
    while (pos < lines.length && lines[pos].indent === indent && isSeqItem(lines[pos].text)) {
      const text = lines[pos].text;
      const rest = text.slice(1).trimStart();
      if (rest === '') {
        pos++;
        items.push(child(indent));
      } else if (/^("[^"]*"|'[^']*'|[^\s"'[{][^:]*?):(\s|$)/.test(rest)) {
        // `- key: value`: the item is a map whose first entry sits on the dash line.
        lines[pos] = { indent: indent + (text.length - rest.length), text: rest };
        items.push(parseMap(lines[pos].indent));
      } else {
        pos++;
        items.push(parseValue(rest));
      }
    }
    return items;
  }

  const root = parseNode(lines[0].indent);
  if (pos < lines.length) throw new Error(`unexpected content: ${lines[pos].text}`);
  return root;
}

/** Splits `---\n<yaml>\n---\n<body>`. Returns null when there is no frontmatter or it does not parse. */
export function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/);
  if (!m) return null;
  try {
    const data = parseYaml(m[1]);
    return data && typeof data === 'object' && !Array.isArray(data) ? { data, body: m[2] ?? '' } : null;
  } catch {
    return null;
  }
}
