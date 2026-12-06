/** What made a backup, by name (a client's backups and local machines' alike). */
const TRIGGERS: Record<string, string> = {
  manual: 'Manual',
  'pre-delete': 'Before delete',
  'pre-restore': 'Before restore',
  'pre-staging': 'For staging',
  'pre-cutover': 'Before cutover',
  'pre-update': 'Before update',
  'pre-move': 'Before moving',
  nightly: 'Nightly',
}
export const backupTrigger = (r: string) => TRIGGERS[r] ?? r
export const BACKUP_TRIGGERS = Object.keys(TRIGGERS)
