import type { HistoryDatabase, SqlValue } from "./storage/history-storage.js";

export interface ExecutedStatement {
  sql: string;
  method: "get" | "all" | "run";
  values: SqlValue[];
}

export const recordHistoryExecutions = function recordHistoryExecutions(real: HistoryDatabase) {
  const executed: ExecutedStatement[] = [];
  const record = (sql: string, method: ExecutedStatement["method"], values: SqlValue[]) => {
    executed.push({
      method,
      sql,
      values: values.map((value) => (value instanceof Uint8Array ? Uint8Array.from(value) : value)),
    });
  };
  const db: HistoryDatabase = {
    close: () => real.close(),
    exec: (sql) => real.exec(sql),
    prepare(sql) {
      const statement = real.prepare(sql);
      return {
        all(...values) {
          record(sql, "all", values);
          return statement.all(...values);
        },
        get(...values) {
          record(sql, "get", values);
          return statement.get(...values);
        },
        run(...values) {
          record(sql, "run", values);
          return statement.run(...values);
        },
      };
    },
    transaction: (work) => real.transaction(work),
  };
  return { db, executed };
};

export const explainHistoryExecution = function explainHistoryExecution(
  real: HistoryDatabase,
  execution: ExecutedStatement,
) {
  return (
    real.prepare(`EXPLAIN QUERY PLAN ${execution.sql}`).all(...execution.values) as {
      detail: string;
    }[]
  ).map((row) => row.detail);
};
