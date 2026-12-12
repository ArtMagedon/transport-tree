export async function createDatabase(databaseUrl) {
  if (!databaseUrl) return null;
  const { Pool } = await import('pg');
  const pool = new Pool({ connectionString: databaseUrl, max: 10, idleTimeoutMillis: 30_000 });
  return {
    query: (text, values = []) => pool.query(text, values),
    connect: () => pool.connect(),
    close: () => pool.end()
  };
}
