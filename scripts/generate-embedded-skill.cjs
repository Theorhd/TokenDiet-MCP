const fs = require('node:fs');
const path = require('node:path');

const rootDir = path.resolve(__dirname, '..');
const skillPath = path.join(rootDir, 'SKILL.md');
const rulePath = path.join(rootDir, 'RULE.md');
const outputPath = path.join(rootDir, 'src', 'installer', 'embedded-skill.ts');

if (!fs.existsSync(skillPath)) {
  console.error('SKILL.md not found at', skillPath);
  process.exit(1);
}

const skillContent = fs.readFileSync(skillPath, 'utf-8');
const ruleContent = fs.existsSync(rulePath) ? fs.readFileSync(rulePath, 'utf-8') : skillContent;

const tsContent = `// Auto-generated from SKILL.md and RULE.md — do not edit directly
import * as fs from 'node:fs';
import * as path from 'node:path';

export const EMBEDDED_SKILL_MD: string = ${JSON.stringify(skillContent)};
export const EMBEDDED_RULE_MD: string = ${JSON.stringify(ruleContent)};

/**
 * Returns the latest full SKILL.md content (for on-demand skill loading).
 */
export function getSkillContent(): string {
  try {
    const candidates = [
      path.resolve(process.cwd(), 'SKILL.md'),
      path.resolve(__dirname, '../../SKILL.md'),
      path.resolve(__dirname, '../SKILL.md'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        return fs.readFileSync(cand, 'utf-8');
      }
    }
  } catch {}
  return EMBEDDED_SKILL_MD;
}

/**
 * Returns the ultra-compact RULE.md (~250 tokens) for always-loaded global rules (CLAUDE.md, rules/*.md).
 * Cuts ~85% of per-turn input token tax vs injecting the full SKILL.md!
 */
export function getRuleContent(): string {
  try {
    const candidates = [
      path.resolve(process.cwd(), 'RULE.md'),
      path.resolve(__dirname, '../../RULE.md'),
      path.resolve(__dirname, '../RULE.md'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) {
        return fs.readFileSync(cand, 'utf-8');
      }
    }
  } catch {}
  return EMBEDDED_RULE_MD;
}
`;

fs.writeFileSync(outputPath, tsContent, 'utf-8');
console.log('Successfully generated src/installer/embedded-skill.ts from SKILL.md and RULE.md');
