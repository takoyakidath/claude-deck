/**
 * Finds the numbered menu Claude Code draws when it asks for approval or a choice, e.g.
 *
 *   Do you want to make this edit to app.ts?
 *   ❯ 1. Yes
 *     2. Yes, allow all edits during this session (shift+tab)
 *     3. No, and tell Claude what to do differently (esc)
 *
 * so the phone can show each option as a big button. Pressing an option's number in Claude Code
 * picks it, so a button only has to send its digit. Only a menu with the ❯ cursor on one of its
 * options counts, which keeps an ordinary numbered list in Claude's answer from turning into buttons.
 */
export interface Choice {
  key: string; // the digit to send
  label: string;
}

export interface ChoiceMenu {
  question: string; // the line above the options, if there is one
  choices: Choice[];
}

const OPTION = /^(❯|›|>)?\s*([1-9])[.)]\s+(.+)$/;

/** Strips the box-drawing borders and padding that some Claude Code versions draw around prompts. */
function clean(line: string): string {
  return line.replace(/^[\s│┃|╭╰]+/, "").replace(/[\s│┃|╮╯]+$/, "");
}

/** Looks only at the bottom of the screen, where an open prompt is. `lines` are screen rows, top to bottom. */
export function findChoiceMenu(lines: string[]): ChoiceMenu | null {
  const rows = lines.map(clean);
  let cursor = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    const m = OPTION.exec(rows[i]);
    if (m && m[1]) {
      cursor = i;
      break;
    }
  }
  if (cursor < 0) return null;

  // Walk out from the cursor line in both directions, allowing short gaps (an option's second line,
  // or a description under it), and stop at the first gap that is too long.
  const found = new Map<number, string>([[cursor, rows[cursor]]]);
  const num = (row: string) => Number(OPTION.exec(row)![2]);
  for (const dir of [-1, 1]) {
    let gap = 0;
    let expect = num(rows[cursor]) + dir;
    for (let i = cursor + dir; i >= 0 && i < rows.length && gap <= 2; i += dir) {
      if (OPTION.test(rows[i])) {
        if (num(rows[i]) !== expect) break; // a different list (e.g. one in Claude's answer above)
        found.set(i, rows[i]);
        expect += dir;
        gap = 0;
      } else if (rows[i] === "" && dir < 0) {
        break; // a blank line above the options ends the menu
      } else {
        gap++;
      }
    }
  }

  const idx = [...found.keys()].sort((a, b) => a - b);
  const choices: Choice[] = idx.map((i) => {
    const m = OPTION.exec(found.get(i)!)!;
    return { key: m[2], label: m[3].trim() };
  });
  // A real menu numbers its options 1, 2, 3… with no gaps.
  if (choices.length < 2 || choices.some((c, n) => c.key !== String(n + 1))) return null;

  let question = "";
  for (let i = idx[0] - 1; i >= Math.max(0, idx[0] - 4); i--) {
    if (rows[i] && !/^[─━╌-]+$/.test(rows[i])) {
      question = rows[i];
      break;
    }
  }
  return { question, choices };
}
