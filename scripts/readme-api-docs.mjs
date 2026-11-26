#!/usr/bin/env node
/*
 * Copyright The OpenTelemetry Authors
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Generates API/option tables inside package READMEs from the TSDoc of the
 * source, so they cannot drift from the code.
 *
 * In a README, wrap the region to be generated in markers:
 *
 *   <!-- typedoc:options interface="FetchInstrumentationConfig" -->
 *   <!-- /typedoc:options -->
 *
 * The content between the markers is replaced with a table of the interface's
 * own (non-inherited) properties: name, type and TSDoc summary. Add
 * `inherited="true"` to the opening marker to include inherited properties.
 * The interface must be exported from the package entry point
 * (`src/index.ts`).
 *
 * Usage:
 *   node scripts/readme-api-docs.mjs          # rewrite READMEs
 *   node scripts/readme-api-docs.mjs --check  # fail if any README is stale
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Application, ReflectionKind } from 'typedoc';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');

const MARKER =
  /(<!-- typedoc:options ([^>]*?)-->\n)([\s\S]*?)(<!-- \/typedoc:options -->)/g;

function parseAttrs(str) {
  return Object.fromEntries(
    [...str.matchAll(/(\w+)="([^"]*)"/g)].map(m => [m[1], m[2]])
  );
}

function escapeCell(s) {
  return s
    .replace(/\|/g, '\\|')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}

function summary(reflection) {
  const parts = reflection.comment?.summary ?? [];
  return parts.map(p => p.text).join('');
}

function renderTable(rows) {
  const header = ['Option', 'Type', 'Description'];
  const body = rows.map(r => [r.name, r.type, r.description]);
  const widths = header.map((h, i) =>
    Math.max(h.length, ...body.map(r => r[i].length))
  );
  const line = cells =>
    `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  return [
    line(header),
    line(widths.map(w => '-'.repeat(w))),
    ...body.map(line),
  ].join('\n');
}

const projects = new Map();
async function convertPackage(pkgDir) {
  if (!projects.has(pkgDir)) {
    const app = await Application.bootstrapWithPlugins({
      entryPoints: [join(pkgDir, 'src/index.ts')],
      tsconfig: join(pkgDir, 'tsconfig.json'),
      readme: 'none',
      logLevel: 'Error',
    });
    const project = await app.convert();
    if (!project) {
      throw new Error(`typedoc failed to convert ${pkgDir}`);
    }
    projects.set(pkgDir, project);
  }
  return projects.get(pkgDir);
}

async function generate(readmePath) {
  const pkgDir = dirname(readmePath);
  const original = readFileSync(readmePath, 'utf8');
  const matches = [...original.matchAll(MARKER)];
  if (matches.length === 0) return null;

  const project = await convertPackage(pkgDir);
  let result = original;
  for (const m of matches) {
    const attrs = parseAttrs(m[2]);
    const reflection = project.getChildByName(attrs.interface);
    if (!reflection || !reflection.kindOf(ReflectionKind.ClassOrInterface)) {
      throw new Error(
        `${readmePath}: interface "${attrs.interface}" is not exported from src/index.ts`
      );
    }
    const rows = (reflection.children ?? [])
      .filter(c => attrs.inherited === 'true' || !c.inheritedFrom)
      .filter(c => !c.comment?.hasModifier('@internal'))
      .map(c => ({
        name: `\`${c.name}\``,
        type: `\`${escapeCell(c.type?.toString() ?? 'unknown')}\``,
        description: escapeCell(summary(c)),
      }));
    const generated = `${m[1]}\n${renderTable(rows)}\n\n${m[4]}`;
    result = result.replace(m[0], () => generated);
  }
  return { original, result };
}

const readmes = execFileSync('git', ['ls-files', '*README.md'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\n')
  .filter(Boolean)
  .map(f => join(root, f))
  .filter(
    f => existsSync(f) && readFileSync(f, 'utf8').includes('typedoc:options')
  );

let stale = 0;
for (const readme of readmes) {
  const out = await generate(readme);
  if (!out || out.original === out.result) continue;
  if (check) {
    stale++;
    console.error(`stale: ${readme.slice(root.length + 1)}`);
  } else {
    writeFileSync(readme, out.result);
    console.log(`updated: ${readme.slice(root.length + 1)}`);
  }
}

if (stale > 0) {
  console.error(
    '\nREADME API docs are out of date. Run `npm run docs:readme` and commit the result.'
  );
  process.exit(1);
}
