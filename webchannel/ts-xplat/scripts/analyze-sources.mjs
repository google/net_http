/** Count physical lines and token-bearing lines, excluding comments/blank lines. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from '../../js/node_modules/typescript/lib/typescript.js';
const root = fileURLToPath(new URL('../../', import.meta.url));
function* sourceFiles(directory, extension, recursive) {
  for (const entry of fs.readdirSync(directory, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    const filename = path.join(directory, entry.name);
    if (entry.isFile() && entry.name.endsWith(extension)) yield filename;
    else if (recursive && entry.isDirectory()) yield* sourceFiles(filename, extension, true);
  }
}
for (const [label, directory, extension] of [
  ['Imported JS (without Closure Library)', 'js/imported_src', '.js'],
  ['Active TS (current layout)', 'js/src', '.ts'],
]) {
  const dir = path.join(root, directory);
  let files = 0, physicalLines = 0, tokenLines = 0;
  for (const filename of sourceFiles(dir, extension, extension === '.ts')) {
    const text = fs.readFileSync(filename, 'utf8');
    const source = ts.createSourceFile(filename, text, ts.ScriptTarget.Latest);
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text);
    const used = new Set();
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
      if (kind <= ts.SyntaxKind.ConflictMarkerTrivia) continue;
      const start = source.getLineAndCharacterOfPosition(scanner.getTokenPos()).line;
      const end = source.getLineAndCharacterOfPosition(scanner.getTextPos() - 1).line;
      for (let line = start; line <= end; line++) used.add(line);
    }
    physicalLines += text.split('\n').length - Number(text.endsWith('\n'));
    tokenLines += used.size;
    files++;
  }
  console.log(JSON.stringify({label, files, physicalLines, tokenLines}));
}
