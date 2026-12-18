// Finding the approval / choice menu on the terminal screen, for the big buttons on the phone.
// Run with: npm test. Bundles src/web/choices.ts on its own so it can be called from Node.
import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "deck-choices-")), "choices.mjs");
await build({ entryPoints: [path.join(root, "src/web/choices.ts")], outfile: out, bundle: true, format: "esm", platform: "neutral", logLevel: "warning" });
const { findChoiceMenu } = await import(out);

const screen = (s) => s.split("\n");

test("an edit approval prompt becomes three buttons", () => {
  const m = findChoiceMenu(
    screen(`● Write(hello.txt)

╭──────────────────────────────────────────────╮
│ Create file                                  │
│ hello.txt                                    │
│ Do you want to create hello.txt?             │
│ ❯ 1. Yes                                     │
│   2. Yes, allow all edits during this session (shift+tab) │
│   3. No, and tell Claude what to do differently (esc) │
╰──────────────────────────────────────────────╯`),
  );
  assert.deepEqual(m, {
    question: "Do you want to create hello.txt?",
    choices: [
      { key: "1", label: "Yes" },
      { key: "2", label: "Yes, allow all edits during this session (shift+tab)" },
      { key: "3", label: "No, and tell Claude what to do differently (esc)" },
    ],
  });
});

test("the cursor can be on any option, and there may be no box", () => {
  const m = findChoiceMenu(
    screen(` Bash command
   npm test
 Do you want to proceed?
   1. Yes
 ❯ 2. No, and tell Claude what to do differently (esc)
`),
  );
  assert.equal(m.question, "Do you want to proceed?");
  assert.deepEqual(m.choices.map((c) => c.key), ["1", "2"]);
});

test("the login method menu as Claude Code draws it (captured from a real screen)", () => {
  const m = findChoiceMenu(
    screen(` Claude Code can be used with your Claude subscription or billed based on API usage through your
 Console account.
 Select login method:
 ❯ 1. Claude account with subscription · Individual, Team, or Enterprise
   2. Anthropic Console account · API usage billing
   3. 3rd-party platform · Bedrock, Microsoft Foundry, Google Vertex AI`),
  );
  assert.equal(m.question, "Select login method:");
  assert.equal(m.choices.length, 3);
});

test("options with a description line under each still count", () => {
  const m = findChoiceMenu(
    screen(` Which database?
 ❯ 1. SQLite
      Simple, one file
   2. Postgres
      Needs a server
   3. Type something.`),
  );
  assert.deepEqual(m.choices.map((c) => c.label), ["SQLite", "Postgres", "Type something."]);
});

test("a numbered list in Claude's answer is not a menu", () => {
  assert.equal(
    findChoiceMenu(
      screen(`● Here is the plan:
  1. Add the route
  2. Write the test
  3. Update the README

> `),
    ),
    null,
  );
});

test("a list above the menu is not mixed into it", () => {
  const m = findChoiceMenu(
    screen(`  1. Add the route
  2. Write the test
 Do you want to proceed?
 ❯ 1. Yes
   2. No`),
  );
  assert.deepEqual(m.choices.map((c) => c.label), ["Yes", "No"]);
});

test("a menu without numbers (the theme picker) gives no buttons", () => {
  assert.equal(
    findChoiceMenu(
      screen(` Choose the text style that looks best with your terminal
 ❯ ✔ Auto (match terminal)
     Dark mode
     Light mode`),
    ),
    null,
  );
});

test("numbers that skip are not a menu", () => {
  assert.equal(findChoiceMenu(screen(` ❯ 2. Yes\n   3. No`)), null);
});
