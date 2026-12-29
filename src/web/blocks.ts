export type Block = { code: false; text: string } | { code: true; text: string; lang: string };

/** Splits Markdown into prose and fenced code. An unclosed fence runs to the end. */
export function splitBlocks(text: string): Block[] {
  const out: Block[] = [];
  let lines: string[] = [];
  let fence: { mark: string; indent: number; lang: string } | null = null;
  const flush = () => {
    const body = lines.join("\n");
    if (fence) out.push({ code: true, text: body, lang: fence.lang });
    else if (body.trim()) out.push({ code: false, text: body.replace(/^\n+|\s+$/g, "") });
    lines = [];
  };
  for (const line of text.split("\n")) {
    const m = line.match(/^(\s*)(`{3,}|~{3,})\s*(.*)$/);
    if (!fence && m && !(m[2][0] === "`" && m[3].includes("`"))) {
      flush();
      fence = { mark: m[2], indent: m[1].length, lang: m[3].trim().split(/\s+/)[0] ?? "" };
    } else if (fence && m && !m[3] && m[2][0] === fence.mark[0] && m[2].length >= fence.mark.length) {
      flush();
      fence = null;
    } else {
      // A fence inside a list is indented; the code itself is not.
      lines.push(fence ? line.replace(new RegExp(`^\\s{0,${fence.indent}}`), "") : line);
    }
  }
  flush();
  return out;
}
