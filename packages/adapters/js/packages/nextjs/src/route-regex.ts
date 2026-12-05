export function replaceAnyCharClass(regexSource: string): string {
  return regexSource.replace(/\[\^\]/g, "[\\s\\S]");
}
