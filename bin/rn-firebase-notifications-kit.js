#!/usr/bin/env node
import fs from 'node:fs';
import { runDoctor, formatReport, PLATFORMS } from '../src/doctor.js';

const HELP = `rn-firebase-notifications-kit — check a React Native project's Firebase push setup

Usage:
  npx rn-firebase-notifications-kit doctor [project-dir] [--platform android|ios] [--strict] [--json]

Options:
  --platform <p>  Check only android or ios (default: both)
  --strict        Exit 1 when there are warnings, not only failures
  --json          Machine-readable output
  -v, --version   Print the version
  -h, --help      Show help

Exit codes: 0 no failures · 1 at least one check failed (with --strict: or warned) · 2 usage error`;

class UsageError extends Error {}
const usageError = (message) => { throw new UsageError(message); };

/**
 * Runs the command and returns the exit code. The code is set through process.exitCode, not
 * process.exit(): process.exit() can end the process before a long report has been written to a pipe.
 */
function main(args) {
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

  if (flags.has('-h') || flags.has('--help') || args.length === 0) { console.log(HELP); return args.length === 0 ? 2 : 0; }
  if (flags.has('-v') || flags.has('--version')) {
    console.log(JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    return 0;
  }
  const unknown = [...flags].filter((f) => f !== '--json' && f !== '--strict');
  if (unknown.length) usageError(`Unknown option: ${unknown[0]}`);
  if (positional[0] !== 'doctor') usageError(`Unknown command: ${positional[0]}`);
  if (positional.length > 2) usageError(`Unexpected argument: ${positional[2]}`);
  if (platform !== undefined && !PLATFORMS.includes(platform)) usageError(`Unknown platform "${platform}". Use android or ios.`);

  let report;
  try {
    report = runDoctor(positional[1] || process.cwd(), { platform });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  console.log(flags.has('--json') ? JSON.stringify(report, null, 2) : formatReport(report));
  const { failed, warnings } = report.summary;
  return failed > 0 || (flags.has('--strict') && warnings > 0) ? 1 : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(error.message);
  console.error('Run with --help to see usage.');
  process.exitCode = 2;
}
