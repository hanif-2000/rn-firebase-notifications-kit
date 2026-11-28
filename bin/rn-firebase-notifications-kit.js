#!/usr/bin/env node
import fs from 'node:fs';
import { runDoctor, formatReport } from '../src/doctor.js';

const HELP = `rn-firebase-notifications-kit — check a React Native project's Firebase push setup

Usage:
  npx rn-firebase-notifications-kit doctor [project-dir] [--json]

Options:
  --json         Machine-readable output
  -v, --version  Print the version
  -h, --help     Show help

Exit codes: 0 no failures · 1 at least one check failed · 2 usage error`;

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('-')));
const positional = args.filter((a) => !a.startsWith('-'));

if (flags.has('-h') || flags.has('--help') || args.length === 0) { console.log(HELP); process.exit(args.length === 0 ? 2 : 0); }
if (flags.has('-v') || flags.has('--version')) {
  console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}
const unknown = [...flags].filter((f) => f !== '--json');
if (positional[0] !== 'doctor' || unknown.length) {
  console.error(unknown.length ? `Unknown option: ${unknown[0]}` : `Unknown command: ${positional[0]}`);
  console.error('Run with --help to see usage.');
  process.exit(2);
}

try {
  const report = runDoctor(positional[1] || process.cwd());
  console.log(flags.has('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
  process.exit(report.summary.failed > 0 ? 1 : 0);
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
