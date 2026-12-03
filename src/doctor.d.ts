export type DoctorStatus = 'pass' | 'fail' | 'warn';

export interface DoctorCheck {
  id: string;
  status: DoctorStatus;
  title: string;
  detail: string | null;
  fix: string | null;
}

export interface DoctorReport {
  root: string;
  checks: DoctorCheck[];
  summary: { passed: number; failed: number; warnings: number };
}

export type DoctorPlatform = 'android' | 'ios';

export interface DoctorOptions {
  /** Run only this platform's native checks. Default: both. */
  platform?: DoctorPlatform;
}

export const PLATFORMS: readonly DoctorPlatform[];

/** Inspect a React Native project folder. Throws when there is no readable package.json or the platform is unknown. */
export function runDoctor(projectDir: string, options?: DoctorOptions): DoctorReport;
export function formatReport(report: DoctorReport): string;
