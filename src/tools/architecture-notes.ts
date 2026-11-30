import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveRoot } from '../core/paths.js';
import { readFileSafe } from '../core/utils.js';
import type { ArchitectureNotes, ArchNote } from '../types/index.js';
import type { CacheManager } from '../core/cache.js';

export interface ArchitectureNotesOptions {
  maxWords?: number;
}

/** Truncate markdown/text cleanly at an exact word boundary without slicing mid-URL or mid-word */
function truncateToWords(content: string, maxWords: number): string {
  const paragraphs = content.split('\n\n');
  let wordCount = 0;
  const selected: string[] = [];
  for (const para of paragraphs) {
    const paraWords = para.trim().split(/\s+/).filter(Boolean);
    if (wordCount + paraWords.length > maxWords) {
      const remaining = maxWords - wordCount;
      if (remaining > 0) {
        selected.push(paraWords.slice(0, remaining).join(' ') + '…');
      }
      break;
    }
    selected.push(para);
    wordCount += paraWords.length;
  }
  return selected.join('\n\n');
}

/** Explicit [cleanLabel, regex] pairs — prevents raw regex syntax leaking into keyConcepts! */
const CONCEPT_PATTERNS: Array<[string, RegExp]> = [
  ['MVC', /\bMVC\b/],
  ['REST', /\bREST\b/],
  ['GraphQL', /\bGraphQL\b/],
  ['CQRS', /\bCQRS\b/],
  ['Event Sourcing', /\bEvent[- ]?Sourcing\b/i],
  ['Microservices', /\bMicroservices?\b/i],
  ['Monolith', /\bMonolith(?:ic)?\b/i],
  ['Hexagonal', /\bHexagonal\b/i],
  ['Clean Architecture', /\bClean\s+Architecture\b/i],
  ['DDD', /\bDDD\b|\bDomain[- ]Driven\b/i],
  ['Event-Driven', /\bEvent[- ]Driven\b/i],
  ['Serverless', /\bServerless\b/i],
  ['MCP', /\bMCP\b|\bModel Context Protocol\b/],
  ['Tree-Sitter', /\bTree[- ]?Sitter\b/i],
  ['SQLite', /\bSQLite\b/i],
  ['Kubernetes', /\bKubernetes\b/i],
  ['Docker', /\bDocker\b/i],
  ['CI/CD', /\bCI\/CD\b/],
  ['TDD', /\bTDD\b/],
  ['BDD', /\bBDD\b/],
  ['PostgreSQL', /\bPostgreSQL\b/i],
  ['MySQL', /\bMySQL\b/i],
  ['MongoDB', /\bMongoDB\b/i],
  ['Redis', /\bRedis\b/i],
  ['React', /\bReact\b/],
  ['Vue', /\bVue\b/],
  ['Angular', /\bAngular\b/],
  ['Svelte', /\bSvelte\b/],
  ['Node.js', /\bNode\.js\b/],
  ['Deno', /\bDeno\b/],
  ['Python', /\bPython\b/],
  ['Rust', /\bRust\b/],
  ['Go', /\bGo\b/],
];

export async function getArchitectureNotes(
  root: string | undefined,
  cache: CacheManager,
  options: ArchitectureNotesOptions = {},
): Promise<ArchitectureNotes> {
  const projectRoot = resolveRoot(root);
  const { maxWords = 800 } = options;

  const archSources: string[] = [];
  const knownPaths = [
    'ARCHITECTURE.md', 'ARCHITECTURE.txt',
    'DESIGN.md', 'SPEC.md', 'PRD.md',
    'CLAUDE.md', 'AGENTS.md',
    'docs/architecture.md', 'docs/architecture/',
    'docs/adr/', 'design/', 'docs/design/',
    'docs/README.md',
    'CONTRIBUTING.md',
  ];

  for (const p of knownPaths) {
    const fullPath = join(projectRoot, p);
    if (existsSync(fullPath)) {
      if (p.endsWith('/')) {
        try {
          const files = readdirSync(fullPath).sort();
          for (const file of files) {
            if (file.endsWith('.md') || file.endsWith('.txt')) {
              archSources.push(join(p, file));
            }
          }
        } catch { /* skip */ }
      } else {
        archSources.push(p);
      }
    }
  }

  if (archSources.length === 0) {
    for (const fallback of ['README.md', 'README.rst']) {
      if (existsSync(join(projectRoot, fallback))) {
        archSources.push(fallback);
        break;
      }
    }
  }

  const sources: ArchNote[] = [];
  const headings: string[] = [];
  const keyConcepts: string[] = [];

  for (const source of archSources) {
    const fullPath = join(projectRoot, source);
    const content = readFileSafe(fullPath);
    if (!content) continue;

    const hMatch = content.match(/^#{1,3}\s+(.+)$/gm);
    if (hMatch) {
      for (const h of hMatch) {
        const heading = h.replace(/^#+\s+/, '').trim();
        if (!headings.includes(heading)) headings.push(heading);
      }
    }

    const words = content.trim().split(/\s+/).filter(Boolean).length;

    for (const [label, pattern] of CONCEPT_PATTERNS) {
      if (pattern.test(content) && !keyConcepts.includes(label)) {
        keyConcepts.push(label);
      }
    }

    const excerpt = words > maxWords ? truncateToWords(content, maxWords) : content;

    sources.push({
      path: source,
      words: Math.min(words, maxWords),
      excerpt,
    });
  }

  return {
    found: archSources,
    headings: headings.slice(0, 50),
    sources,
    keyConcepts: keyConcepts.slice(0, 20),
  };
}
