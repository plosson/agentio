import { writeJson } from '../../utils/output';

/** Elastic's answer as it came: JSON indented for people, or on one line with --json; text as it is. */
export function printResult(data: unknown, json: boolean | undefined): void {
  if (typeof data === 'string') {
    process.stdout.write(data.endsWith('\n') || data === '' ? data : `${data}\n`);
    return;
  }
  writeJson(data, json ? undefined : 2);
}
