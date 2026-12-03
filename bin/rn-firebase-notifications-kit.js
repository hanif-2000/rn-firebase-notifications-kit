#!/usr/bin/env node
import fs from 'node:fs';
import { runDoctor, formatReport, PLATFORMS } from '../src/doctor.js';

const HELP = `rn-firebase-notifications-kit — check a React Native project's Firebase push setup

Usage:
  npx rn-firebase-notifications-kit doctor [project-dir] [--platform android|ios] [--json]

Options:
  --platform <p>  Check only android or ios (default: both)
  --json          Machine-readable output
  -v, --version   Print the version
  -h, --help      Show help

Exit codes: 0 no failures · 1 at least one check failed · 2 usage error`;

const usageError = (message) => {
  console.error(message);
  console.error('Run with --help to see usage.');
  process.exit(2);
};

const args = process.argv.slice(2);
const flags = new Set();
const positional = [];
let platform;
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--platform' || arg.startsWith('--platform=')) {
    const value = arg === '--platform' ? args[++i] : arg.slice('--platform='.length);
    if (!value || value.startsWith('-')) usageError('--platform needs a value: android or ios');
    platform = value;
  } else if (arg.startsWith('-')) flags.add(arg);
  else positional.push(arg);
}

if (flags.has('-h') || flags.has('--help') || args.length === 0) { console.log(HELP); process.exit(args.length === 0 ? 2 : 0); }
if (flags.has('-v') || flags.has('--version')) {
  console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  process.exit(0);
}
const unknown = [...flags].filter((f) => f !== '--json');
if (unknown.length) usageError(`Unknown option: ${unknown[0]}`);
if (positional[0] !== 'doctor') usageError(`Unknown command: ${positional[0]}`);
if (positional.length > 2) usageError(`Unexpected argument: ${positional[2]}`);
if (platform !== undefined && !PLATFORMS.includes(platform)) usageError(`Unknown platform "${platform}". Use android or ios.`);

try {
  const report = runDoctor(positional[1] || process.cwd(), { platform });
  console.log(flags.has('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
  process.exit(report.summary.failed > 0 ? 1 : 0);
} catch (error) {
  console.error(error.message);
  process.exit(2);
}
