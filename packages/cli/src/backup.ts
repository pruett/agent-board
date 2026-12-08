/**
 * `board backup`'s pure parts: the dump's name, which old dumps go, and pg_dump's arguments with the
 * password moved out of argv (where `ps` shows it) into `PGPASSWORD`.
 */

/** A dump's file name: `board-20261208T201500Z.dump`, so names sort by time. */
export const backupName = (at: Date): string =>
  `board-${at.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}.dump`

const dumpName = /^board-\d{8}T\d{6}Z\.dump$/

/** Of the files in the backups folder, the dumps to delete so the newest `keep` remain. Other files stay. */
export const toPrune = (names: ReadonlyArray<string>, keep: number): ReadonlyArray<string> => {
  const dumps = names.filter((n) => dumpName.test(n)).sort()
  return dumps.slice(0, Math.max(0, dumps.length - keep))
}

/** The connection string pg_dump gets, and the password it reads from `PGPASSWORD` instead. */
export const pgDumpTarget = (connectionString: string): { readonly dbname: string; readonly password?: string } => {
  try {
    const u = new URL(connectionString)
    if (!u.password) return { dbname: connectionString }
    const password = decodeURIComponent(u.password)
    u.password = ""
    return { dbname: u.toString().replace(/:@/, "@"), password }
  } catch {
    // A key=value string: pass it as given.
    return { dbname: connectionString }
  }
}
