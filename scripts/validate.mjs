#!/usr/bin/env node
/**
 * Zero-dependency repository validator for connectome-field-notes.
 *
 * Checks:
 *  1. All JSON recipes under recipes/ parse cleanly, carry required metadata,
 *     and contain no obvious raw secrets.
 *  2. All relative Markdown links in README.md, CONTRIBUTING.md, models/,
 *     docs/, extensions/, recipes/, and patches/ resolve locally.
 *  3. All TypeScript extension entrypoints under extensions/ syntax-check
 *     cleanly, and extensions/example-pinboard/index.ts passes a smoke check.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const errors = [];

function walk(dir, predicate, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, predicate, out);
    } else if (predicate(full, entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function rel(p) {
  return path.relative(ROOT, p) || '.';
}

// --- 1. Recipe JSON validation -----------------------------------------------

const SECRET_PATTERNS = [
  { label: 'Anthropic key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { label: 'OpenAI key', re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/ },
  { label: 'GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/ },
  { label: 'Slack token', re: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/ },
];

function validateRecipes() {
  const recipeFiles = walk(path.join(ROOT, 'recipes'), (_, name) => name.endsWith('.json'));
  for (const file of recipeFiles) {
    const raw = fs.readFileSync(file, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      errors.push(`recipe ${rel(file)}: invalid JSON (${err.message})`);
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      errors.push(`recipe ${rel(file)}: top-level JSON must be an object`);
      continue;
    }
    const hasMeta =
      (typeof parsed.name === 'string' && parsed.name.trim().length > 0) ||
      (typeof parsed.description === 'string' && parsed.description.trim().length > 0) ||
      (typeof parsed.model === 'string' && parsed.model.trim().length > 0);
    if (!hasMeta) {
      errors.push(`recipe ${rel(file)}: must define at least one of "name", "description", or "model"`);
    }
    for (const { label, re } of SECRET_PATTERNS) {
      if (re.test(raw)) {
        errors.push(`recipe ${rel(file)}: appears to contain a raw ${label} (use \${ENV_VAR} placeholders)`);
      }
    }
  }
  console.log(`[ok] recipes checked: ${recipeFiles.length} JSON file(s)`);
}

// --- 2. Markdown local link validation ---------------------------------------

function stripCode(md) {
  // Remove fenced code blocks and inline code spans before scanning for links.
  return md
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/`[^`\n]*`/g, '');
}

function validateMarkdownLinks() {
  const mdFiles = [
    path.join(ROOT, 'README.md'),
    path.join(ROOT, 'CONTRIBUTING.md'),
    ...walk(path.join(ROOT, 'models'), (_, n) => n.endsWith('.md')),
    ...walk(path.join(ROOT, 'docs'), (_, n) => n.endsWith('.md')),
    ...walk(path.join(ROOT, 'extensions'), (_, n) => n.endsWith('.md')),
    ...walk(path.join(ROOT, 'recipes'), (_, n) => n.endsWith('.md')),
    ...walk(path.join(ROOT, 'patches'), (_, n) => n.endsWith('.md')),
  ].filter((p) => fs.existsSync(p));

  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let totalLinks = 0;

  for (const file of mdFiles) {
    const text = stripCode(fs.readFileSync(file, 'utf8'));
    const dir = path.dirname(file);
    for (const match of text.matchAll(linkRe)) {
      const target = match[1].replace(/^<|>$/g, '');
      if (
        !target ||
        target.startsWith('#') ||
        /^(?:https?:|mailto:|tel:|data:)/i.test(target)
      ) {
        continue;
      }
      totalLinks += 1;
      const cleanPath = decodeURIComponent(target.split('#')[0].split('?')[0]);
      if (!cleanPath) continue;
      const resolved = path.resolve(dir, cleanPath);
      if (!fs.existsSync(resolved)) {
        errors.push(`broken link in ${rel(file)}: "${target}" -> ${rel(resolved)} not found`);
      }
    }
  }
  console.log(`[ok] markdown links checked: ${totalLinks} local link(s) across ${mdFiles.length} file(s)`);
}

// --- 3. Extension TypeScript syntax + smoke validation -----------------------

async function validateExtensions() {
  const tsFiles = walk(path.join(ROOT, 'extensions'), (_, name) => name.endsWith('.ts'));
  for (const file of tsFiles) {
    const src = fs.readFileSync(file, 'utf8');
    try {
      const js = stripTypeScriptTypes(src, { mode: 'strip' });
      const strippedForScript = js
        .replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
        .replace(/^\s*export\s+(?=(?:async\s+)?(?:function|class|const|let|var)\b)/gm, '');
      new vm.Script(strippedForScript, { filename: rel(file) });
    } catch (err) {
      errors.push(`extension ${rel(file)}: TypeScript syntax check failed (${err.message})`);
    }
  }

  // Runtime smoke check on example-pinboard (type-only imports erase cleanly in Node)
  const pinboardPath = path.join(ROOT, 'extensions', 'example-pinboard', 'index.ts');
  if (fs.existsSync(pinboardPath)) {
    try {
      const mod = await import(pathToFileURL(pinboardPath).href);
      assert.equal(typeof mod.register, 'function', 'example-pinboard must export register()');
      let registeredFactory = null;
      mod.register(
        { registerModule(factory) { registeredFactory = factory; } },
        { maxPins: 2 },
      );
      assert.equal(typeof registeredFactory, 'function', 'register() must pass a module factory');
      const instance = registeredFactory({
        timeZone: 'UTC',
        storePath: '/tmp',
        model: 'test-model',
        config: { maxPins: 2 },
      });
      let persisted = null;
      await instance.start({
        getState: () => persisted,
        setState: (next) => { persisted = next; },
      });
      assert.equal(instance.name, 'pinboard');
      assert.equal(instance.getTools().length, 1);

      const emptyList = await instance.handleToolCall({ name: 'board', input: { action: 'list' } });
      assert.equal(emptyList.success, true);

      const pin1 = await instance.handleToolCall({ name: 'board', input: { action: 'pin', text: 'First note' } });
      assert.equal(pin1.success, true);
      assert.deepEqual(persisted, { pins: ['First note'] });

      const unpin = await instance.handleToolCall({ name: 'board', input: { action: 'unpin', number: 1 } });
      assert.equal(unpin.success, true);
      assert.deepEqual(persisted, { pins: [] });

      const bad = await instance.handleToolCall({ name: 'board', input: { action: 'unpin', number: 1 } });
      assert.equal(bad.success, false);
    } catch (err) {
      errors.push(`extension example-pinboard smoke test failed: ${err.message}`);
    }
  }

  console.log(`[ok] extensions checked: ${tsFiles.length} TypeScript file(s)`);
}

async function main() {
  validateRecipes();
  validateMarkdownLinks();
  await validateExtensions();

  if (errors.length > 0) {
    console.error(`\nValidation failed with ${errors.length} error(s):`);
    for (const e of errors) {
      console.error(`  - ${e}`);
    }
    process.exit(1);
  }
  console.log('\nAll connectome-field-notes checks passed.');
}

await main();
