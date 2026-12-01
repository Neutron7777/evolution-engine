/** One line that says what the audit looked at, so a clean result is not a blank. */
export function auditFooter({ active = 0, retired = 0, archiveFiles = 0, ledgerRecords = 0 } = {}) {
  return `审计范围：生效 ${active} 条 · 已退役 ${retired} 条 · 归档 ${archiveFiles} 份 · 账本 ${ledgerRecords} 条`
}
