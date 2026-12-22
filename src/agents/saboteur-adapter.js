import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { runSaboteur } from './saboteur.js';

const DEFAULT_PROJECT_DIR = path.resolve('demo');
const DEFAULT_SOURCE_DIR = 'src';

async function findJavaScriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      files.push(...(await findJavaScriptFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(fullPath);
    }
  }

  return files;
}

/**
 * Creates an orchestrator-compatible Saboteur adapter.
 *
 * @param {object} options
 * @param {string} [options.projectDir]
 * @param {string} [options.sourceDir]
 * @param {Iterable<string>} [options.skipIds]
 * @param {boolean} [options.includeCode]
 * @returns {{ generateMutants: () => Promise<Array<object>> }}
 */
export function createSaboteurAdapter(options = {}) {
  const projectDir = path.resolve(options.projectDir ?? DEFAULT_PROJECT_DIR);
  const sourceDir = path.resolve(projectDir, options.sourceDir ?? DEFAULT_SOURCE_DIR);
  const sourceDirRelative = path.relative(projectDir, sourceDir);

  if (
    sourceDirRelative === '..' ||
    sourceDirRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(sourceDirRelative)
  ) {
    throw new RangeError('sourceDir must remain inside projectDir.');
  }

  return {
    async generateMutants() {
      const files = await findJavaScriptFiles(sourceDir);
      const mutants = [];

      for (const absolutePath of files) {
        const source = await readFile(absolutePath, 'utf8');
        const filePath = path.relative(projectDir, absolutePath).split(path.sep).join('/');

        const discovered = runSaboteur({
          source,
          filePath,
          skipIds: options.skipIds,
          includeCode: options.includeCode,
        });

        for (const mutant of discovered) {
          mutants.push({
            ...mutant,
            file: mutant.filePath,
            change: mutant.description,
          });
        }
      }

      return mutants;
    },
  };
}
