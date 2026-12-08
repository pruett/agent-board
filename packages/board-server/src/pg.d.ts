// What board-server uses of `pg` (no @types/pg in this repo): a Pool that emits "error" for an idle
// client that lost its connection.
declare module "pg" {
  export type QueryResult = { rows: Record<string, unknown>[]; rowCount?: number | null }
  export type PoolClient = { query(text: string, values?: unknown[]): Promise<QueryResult>; release(error?: unknown): void }
  export class Pool {
    constructor(options: { connectionString: string; max?: number })
    query(text: string, values?: unknown[]): Promise<QueryResult>
    connect(): Promise<PoolClient>
    end(): Promise<void>
    on(event: "error", listener: (error: Error) => void): this
  }
  const pg: { Pool: typeof Pool }
  export default pg
}
