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

/** Inspect a React Native project folder. Throws only when there is no readable package.json. */
export function runDoctor(projectDir: string): DoctorReport;
export function formatReport(report: DoctorReport): string;
