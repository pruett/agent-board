declare module "pg" {
  export interface QueryResult {
    rows: Record<string, unknown>[]
    rowCount: number | null
  }
  export interface PoolClient {
    query(text: string, values?: unknown[]): Promise<QueryResult>
    release(err?: Error | boolean): void
    on(event: "error", listener: (error: Error) => void): this
    off(event: "error", listener: (error: Error) => void): this
  }
  export interface PoolConfig {
    connectionString?: string
    max?: number
    connectionTimeoutMillis?: number
    query_timeout?: number
    keepAlive?: boolean
    keepAliveInitialDelayMillis?: number
  }
  export class Pool {
    constructor(config?: PoolConfig)
    connect(): Promise<PoolClient>
    query(text: string, values?: unknown[]): Promise<QueryResult>
    end(): Promise<void>
    on(event: "error", listener: (error: Error) => void): this
  }
  const pg: { Pool: typeof Pool }
  export default pg
}
